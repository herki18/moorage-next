//! Hands this process's own stdin to the queued command, which the service starts elsewhere. Passing
//! the open file itself, not its bytes, keeps everything as in a direct run: end-of-file,
//! back-pressure, the position in a file, and input the command never reads stays unread.

use std::ffi::{OsString, c_int, c_void};
use std::fs;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio, exit};
use std::thread;

/// First argument of this program when the service starts it in front of the real command.
pub const LAUNCH_VERB: &str = "__with-input";

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum InputKind {
    /// A pipe or a file, as a shell sets up with `|` and `<`: this command's alone.
    Given,
    /// A socket that agents' programs leave open and never write to.
    Open,
}

/// None for a terminal and for /dev/null: there the queued command gets /dev/null.
pub fn kind() -> Option<InputKind> {
    let meta = fs::metadata("/proc/self/fd/0").ok()?;
    let kind = meta.file_type();
    if kind.is_fifo() || kind.is_file() {
        Some(InputKind::Given)
    } else if kind.is_socket() {
        Some(if bytes_waiting() > 0 {
            InputKind::Given
        } else {
            InputKind::Open
        })
    } else {
        // SAFETY: isatty only looks at the descriptor.
        let quiet = kind.is_char_device() && (meta.rdev() == DEV_NULL || unsafe { isatty(0) } == 1);
        (!quiet).then_some(InputKind::Given)
    }
}

const DEV_NULL: u64 = 0x103;
const FIONREAD: u64 = 0x541b;
const SOL_SOCKET: c_int = 1;
const SCM_RIGHTS: c_int = 1;
const MSG_CMSG_CLOEXEC: c_int = 0x4000_0000;

#[repr(C)]
struct IoVec {
    base: *mut c_void,
    len: usize,
}

#[repr(C)]
struct MsgHdr {
    name: *mut c_void,
    name_len: u32,
    iov: *mut IoVec,
    iov_len: usize,
    control: *mut c_void,
    control_len: usize,
    flags: c_int,
}

/// `struct cmsghdr` with room for one descriptor, as 64-bit Linux lays it out.
#[repr(C, align(8))]
struct FdMessage {
    len: usize,
    level: c_int,
    kind: c_int,
    fd: c_int,
}

const FD_MESSAGE_LEN: usize = 20;

unsafe extern "C" {
    fn isatty(fd: c_int) -> c_int;
    fn ioctl(fd: c_int, request: u64, ...) -> c_int;
    fn sendmsg(fd: c_int, message: *const MsgHdr, flags: c_int) -> isize;
    fn recvmsg(fd: c_int, message: *mut MsgHdr, flags: c_int) -> isize;
}

fn bytes_waiting() -> c_int {
    let mut count: c_int = 0;
    // SAFETY: FIONREAD writes one int.
    if unsafe { ioctl(0, FIONREAD, &mut count) } == 0 {
        count
    } else {
        0
    }
}

fn with_message<T>(control: &mut FdMessage, run: impl FnOnce(&mut MsgHdr) -> T) -> T {
    let mut byte = 0u8;
    let mut iov = IoVec {
        base: (&raw mut byte).cast(),
        len: 1,
    };
    let mut message = MsgHdr {
        name: std::ptr::null_mut(),
        name_len: 0,
        iov: &mut iov,
        iov_len: 1,
        control: (&raw mut *control).cast(),
        control_len: size_of::<FdMessage>(),
        flags: 0,
    };
    run(&mut message)
}

fn send_stdin(to: &UnixStream) -> io::Result<()> {
    let mut control = FdMessage {
        len: FD_MESSAGE_LEN,
        level: SOL_SOCKET,
        kind: SCM_RIGHTS,
        fd: 0,
    };
    // SAFETY: every pointer in the message outlives the call.
    let sent = with_message(&mut control, |message| unsafe {
        sendmsg(to.as_raw_fd(), message, 0)
    });
    if sent == 1 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn receive_fd(from: &UnixStream) -> io::Result<OwnedFd> {
    let mut control = FdMessage {
        len: 0,
        level: 0,
        kind: 0,
        fd: -1,
    };
    // SAFETY: every pointer in the message outlives the call.
    let received = with_message(&mut control, |message| unsafe {
        recvmsg(from.as_raw_fd(), message, MSG_CMSG_CLOEXEC)
    });
    if received != 1
        || control.kind != SCM_RIGHTS
        || control.len != FD_MESSAGE_LEN
        || control.fd < 0
    {
        return Err(io::Error::other("no input was handed over"));
    }
    // SAFETY: the kernel just made this descriptor for us.
    Ok(unsafe { OwnedFd::from_raw_fd(control.fd) })
}

/// Where the command collects this process's stdin. The folder is the service's own, closed to other users.
pub struct Offer {
    pub socket: PathBuf,
}

impl Offer {
    pub fn new(folder: &Path) -> io::Result<Self> {
        let socket = folder.join(format!("input-{}", std::process::id()));
        let _ = fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket)?;
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = send_stdin(&stream);
            }
        });
        Ok(Self { socket })
    }
}

impl Drop for Offer {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket);
    }
}

/// `__with-input <socket> <program> [arguments]`: becomes the program, with the caller's stdin.
pub fn launch(args: &[OsString]) -> ! {
    let [socket, program, rest @ ..] = args else {
        exit(2)
    };
    let error = match UnixStream::connect(socket).and_then(|stream| receive_fd(&stream)) {
        Ok(stdin) => {
            let error = Command::new(program)
                .args(rest)
                .stdin(Stdio::from(stdin))
                .exec();
            eprintln!(
                "[builds] could not start {}: {error}",
                program.to_string_lossy()
            );
            exit(127)
        }
        Err(error) => error,
    };
    // Running it with other input than it was given would be worse than not running it.
    eprintln!("[builds] the command's input is gone ({error}); run it again.");
    exit(75)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hands_over_the_open_file_itself() {
        let (ours, theirs) = UnixStream::pair().unwrap();
        send_stdin(&ours).unwrap();
        let received = receive_fd(&theirs).unwrap();
        let identity = |path: String| fs::metadata(path).map(|m| (m.dev(), m.ino())).unwrap();
        assert_eq!(
            identity(format!("/proc/self/fd/{}", received.as_raw_fd())),
            identity("/proc/self/fd/0".to_string())
        );
        ours.shutdown(std::net::Shutdown::Both).unwrap();
        assert!(receive_fd(&theirs).is_err());
    }
}

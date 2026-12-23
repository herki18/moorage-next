const { parentPort, threadId, workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const { createRequire } = require("node:module");
const { lock, requireFrom } = workerData;
const KERNEL32 = "t3-spawn-kernel32";
const PROCESS_TERMINATE_AND_SET_QUOTA = 0x0101;
let ffi;
const loadFfi = () => {
  if (ffi !== undefined) return ffi;
  try {
    ffi = createRequire(requireFrom)("ffi-rs");
    ffi.open({ library: KERNEL32, path: "kernel32.dll" });
  } catch {
    // The server still puts the process in its jobs once it hears of it.
    ffi = null;
  }
  return ffi;
};
const joinJobs = (pid, jobs) => {
  if (!ffi || pid === undefined) return;
  const { DataType, load } = ffi;
  const call = (funcName, retType, paramsType, paramsValue) =>
    load({ library: KERNEL32, funcName, retType, paramsType, paramsValue });
  const { BigInt: Handle, I32, U32 } = DataType;
  try {
    const rights = PROCESS_TERMINATE_AND_SET_QUOTA;
    const target = call("OpenProcess", Handle, [U32, I32, U32], [rights, 0, pid]);
    if (target === 0n) return;
    for (const job of jobs) call("AssignProcessToJobObject", I32, [Handle, Handle], [job, target]);
    call("CloseHandle", I32, [Handle], [target]);
  } catch {}
};
const locked = (launch) => {
  if (lock === undefined) return launch();
  // Wait on the owner compareExchange saw: an unlock after it changes the value, so no wakeup is lost.
  for (let owner; (owner = Atomics.compareExchange(lock, 0, 0, threadId)) !== 0;)
    Atomics.wait(lock, 0, owner);
  try {
    return launch();
  } finally {
    Atomics.store(lock, 0, 0);
    Atomics.notify(lock, 0, 1);
  }
};
const children = new Map();
const post = (message, transfer) => parentPort.postMessage(message, transfer);
const serialize = (error) => {
  const out = { message: String(error && error.message) };
  for (const key of ["code", "errno", "syscall", "path", "spawnargs"]) {
    if (error && error[key] !== undefined) out[key] = error[key];
  }
  return out;
};
parentPort.on("message", (request) => {
  const { id } = request;
  if (request.type === "spawn") {
    let child;
    if (request.jobs) loadFfi();
    try {
      child = locked(() => spawn(request.command, request.args, request.options));
    } catch (error) {
      post({ type: "error", id, error: serialize(error) });
      return;
    }
    if (request.jobs) joinJobs(child.pid, request.jobs);
    children.set(id, child);
    child.on("spawn", () => post({ type: "spawn", id, pid: child.pid }));
    child.on("error", (error) => post({ type: "error", id, error: serialize(error) }));
    child.on("exit", (code, signal) => post({ type: "exit", id, code, signal }));
    // Output can still arrive after exit; close follows the last of it.
    child.on("close", () => {
      children.delete(id);
      post({ type: "close", id });
    });
    child.stdio?.forEach((stream, fd) => {
      if (!stream) return;
      stream.on("error", (error) =>
        post({ type: "stream-error", id, fd, error: serialize(error) }),
      );
      if (fd === 0) return;
      // Cloning a Buffer copies its whole backing store; copy the bytes once and transfer them.
      stream.on("data", (chunk) => {
        const data = new Uint8Array(chunk);
        post({ type: "data", id, fd, data }, [data.buffer]);
      });
      stream.on("end", () => post({ type: "eof", id, fd }));
    });
    return;
  }
  const child = children.get(id);
  if (child === undefined) {
    if (request.type === "write")
      post({
        type: "written",
        id,
        fd: request.fd,
        error: { message: "write after exit", code: "EPIPE" },
      });
    if (request.type === "end") post({ type: "finished", id, fd: request.fd });
    return;
  }
  const stream = child.stdio?.[request.fd];
  switch (request.type) {
    case "write":
      if (!stream || stream.destroyed) {
        post({
          type: "written",
          id,
          fd: request.fd,
          error: { message: "write after end", code: "EPIPE" },
        });
        return;
      }
      try {
        stream.write(request.data, (error) =>
          post({
            type: "written",
            id,
            fd: request.fd,
            error: error ? serialize(error) : undefined,
          }),
        );
      } catch (error) {
        post({ type: "written", id, fd: request.fd, error: serialize(error) });
      }
      return;
    case "end":
      if (!stream || stream.destroyed || stream.writableFinished)
        post({ type: "finished", id, fd: request.fd });
      else stream.end(() => post({ type: "finished", id, fd: request.fd }));
      return;
    case "flow":
      if (request.paused) stream?.pause();
      else stream?.resume();
      return;
    case "destroy":
      stream?.destroy();
      return;
    case "kill":
      try {
        child.kill(request.signal);
      } catch {}
      return;
  }
});

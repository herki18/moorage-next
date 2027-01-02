# Put back Moorage Next's Work Items, skills and Products

The main server saves its Work Items, skills, Products and their instructions together once a day. It keeps the last 14 backups, and sends the newest to one computer it is linked to with full access. If that computer stays away for three days, another linked computer takes over. Settings > Products, and the main server's page in the phone apps, say when the last one was made and in which folder it is, on both computers.

A backup does not hold artifacts, chat history or the keys of MCP servers.

## When the main server's disk is lost

1. Install Moorage Next on a Linux computer. A new server has no lists of its own.
2. Find the newest backup on the linked computer. It is a folder named after the day, such as `2027-01-02T03-04-05Z-1a2b3c4d`, in `<data>/userdata/moorage/backups-received/<number>`. `<data>` is `~/.local/share/moorage-next/home` on Linux and `%LOCALAPPDATA%\MoorageNext\home` on Windows, unless you chose another folder.
3. Copy that whole folder to the new server.
4. On the new server, run this with Moorage Next's own `t3`, `<data>/runtime/versions/<version>/t3`:

   ```sh
   t3 backup restore <folder> --base-dir <data>
   ```

   It checks the backup first, then stops the background service, puts the lists back and starts the service again. A server you started yourself has to be stopped first.

5. Link your other computers to the new server, and it to them, with full access.

## When it refuses

- **The server already has Work Items, skills or Products.** Nothing was changed. To replace them with the backup, run the command again with `--replace`. What was there is moved to a folder that the command names.
- **The backup is damaged or incomplete.** Nothing was changed. Use the one from the day before.
- **The backup is from a version this server does not know.** Update Moorage Next on the server, then run it again.

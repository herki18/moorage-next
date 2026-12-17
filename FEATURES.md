# What Moorage Next adds to T3 Code

Moorage Next is an unofficial fork of T3 Code. This file lists what it adds, one line each, with
the Work Item behind it where there is one and the pull request that brought it. A pull request that
adds, changes or removes a feature updates its line here. Numbers like moorage#7041 are Work Items
in Moorage, the tracker the maintainer uses; they are not public.

Products, Work and agents' Work tools need a Moorage Next server running on its own on Linux; a
desktop app's built-in server keeps neither. Unless a line says otherwise, a feature is in the web
and desktop app.

## Products and Projects

- Products and their Projects are added, renamed and removed in Settings. The Linux server keeps
  them, so every browser, desktop app and phone connected to it shows the same ones. (moorage#7009,
  [#2](https://github.com/herki18/moorage-next/pull/2),
  [#12](https://github.com/herki18/moorage-next/pull/12))
- The top bar says which Product or Project you are in and narrows the pages to it.
  (moorage#7010, [#2](https://github.com/herki18/moorage-next/pull/2))
- Pull requests and Issues show only the repositories you want to see; a fork's original starts
  hidden. The phone apps hide the original too but can't choose yet. (moorage#7011,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- A pull request is never opened on a repository picked only by a remote's name. When a checkout's
  remotes name a fork and its original and no default is set, opening one is refused with how to
  choose, instead of going to the original. (Bug 10005,
  [#35](https://github.com/herki18/moorage-next/pull/35))
- Get the code clones a Project onto a connected computer you choose, into its code folder by
  host/owner/name, on the Project's branch, then runs setup (the repository's t3.json setup script,
  else the Project's setup command) and shows its output. Progress and Cancel are live, failures
  say why in plain words with Try again, and a folder that already holds the repository can be
  used as it is. (Story 10011)
- Each computer has one default checkout of each Project, kept with the Products: the first one
  made or found there. A new thread in a Project (sidebar, shortcut, command palette, a Work Item's
  Work on it) starts in that computer's default checkout in its own worktree, where setup runs
  (the checkout's own t3.json setup script, else the Project's). With no checkout there yet, the
  thread clones one and shows Cloning; the server keeps its first message and sends it once the
  code is there, even if the page reloads. The phone does not start threads in a Project yet. (Story 10012)
- A Project's settings list each connected computer with its checkouts of the Project and its
  default, with Get the code where it has none. Make default picks another checkout there. Remove
  only forgets a checkout: its folder, files and threads stay, and its threads show under All
  instead of the Project. A forgotten checkout comes back with Bring back, or with Get the code's
  Use it on its folder. Forgetting a computer's default leaves it with none until one is chosen or
  a new checkout is made. Not on the phone apps yet. (Story 10013)
- Agents on the server that keeps Products read where a Project's code is (`project_checkouts`:
  each computer, its checkouts and its default) and get it onto this computer or a linked one
  (`project_get_code`), the way Get the code does. Only a full-access turn may clone; others are
  told why. A computer that is not linked to the server cannot be read or cloned onto by an agent.
  (Story 10014)
- Every new thread in a project starts in a fresh folder of its own, on a new branch from the
  latest base branch: the computer fetches into its checkout (the shared copy), then makes the
  folder in `threads/` inside its code folder, a full copy by default or a worktree. The Workspace
  menu says Fresh folder, and Continue in starts a thread in another thread's folder. Archiving
  keeps the folder; deleting the thread asks Keep folder or Delete folder and warns of commits that
  are not pushed, changes that are not committed, or work it could not check. Settings > Worktrees
  turns it off per computer or project (then threads start as in T3 Code), chooses full copy or
  worktree and the location; the cleanup rules cover fresh folders made as worktrees, and full
  copies stay until deleted. A Project's page lists each computer's thread folders with Open
  thread and Delete, which names the threads using the folder and refuses while an agent works in
  it. A project that tracks other repositories gets T3 Code's task folder instead. On both phones
  the setup card names a fresh folder's steps and offers Start anyway. Agents' and scheduled
  threads in a worktree get one the same way. (Story 10196)

## Work

- Work Items, Milestones and Goals are kept on Moorage Next's own server, in a shape Moorage's items
  can be copied into. New Work Items and Milestones get numbers of 10000 and up; copied ones keep
  their numbers. (moorage#7033, moorage#7047, [#13](https://github.com/herki18/moorage-next/pull/13),
  [#28](https://github.com/herki18/moorage-next/pull/28))
- A pull request linked to a Work Item is followed on its forge, wherever it was merged. Once it
  merges, a Story or Bug whose acceptance lines all have landings in it moves to Merged by itself,
  ready to be marked Done. (Bug 10007, [#37](https://github.com/herki18/moorage-next/pull/37))
- A Work Item says what is happening, what it needs from you and the proof for each acceptance line,
  and shows where its thread and pull request are. (moorage#7012,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- The Work list sorts by any column and narrows to Epics, Features, Stories or Bugs, and so does a
  Milestone's list. (moorage#7041, Story 10000, [#20](https://github.com/herki18/moorage-next/pull/20),
  [#30](https://github.com/herki18/moorage-next/pull/30))
- A Milestone counts only finished items and shows the same rows as the Work list. (moorage#7019,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- A Goal page shows whether a Goal is getting better; Goals can't yet be made or measured in the
  app. (moorage#7014, [#2](https://github.com/herki18/moorage-next/pull/2))
- The phone app shows Products, Work Items and Milestones.
  ([#2](https://github.com/herki18/moorage-next/pull/2))
- A thread holds its Work Items, and each item shows its threads. (moorage#7034,
  [#14](https://github.com/herki18/moorage-next/pull/14))
- Agents read, file and update Work Items, and accept, reject or mark one Done when you ask.
  Accepting is one click, with no words needed. (moorage#7037, Story 10001,
  [#16](https://github.com/herki18/moorage-next/pull/16),
  [#31](https://github.com/herki18/moorage-next/pull/31))
- An agent plans an Epic or a Feature with the items under it. You or an agent can move a Story or
  Bug under another Feature, or a Feature under an Epic, after it is filed. (Story 10000,
  [#30](https://github.com/herki18/moorage-next/pull/30))
- Every agent with the Work tools gets the rules, and names items like Bug 233 so they show as
  chips. (moorage#7042, [#22](https://github.com/herki18/moorage-next/pull/22))
- A Work Item or artifact named in a thread shows as a chip, and one click opens it on the right.
  (moorage#7042, [#21](https://github.com/herki18/moorage-next/pull/21))

## Artifacts

- Each server's Artifacts page keeps the pages, pictures, recordings, websites, files and notes made
  in its threads. They stay when a thread is deleted, and removed ones go to a bin. (moorage#7021,
  [#7](https://github.com/herki18/moorage-next/pull/7))
- A thread lists its artifacts, and any artifact except a website can be attached to a message.
  (moorage#7023, [#7](https://github.com/herki18/moorage-next/pull/7))
- An artifact keeps its earlier versions, takes comments pinned to a spot, and can be shared by a
  link that ends on a date you set or when you switch it off. (moorage#7038,
  [#18](https://github.com/herki18/moorage-next/pull/18))
- Websites and prototypes open from Artifacts, in the app or a new tab, walled off from the app.
  (moorage#7039, [#17](https://github.com/herki18/moorage-next/pull/17))
- Pictures and Snaps an agent made show as thumbnails under its reply. (moorage#7043,
  [#23](https://github.com/herki18/moorage-next/pull/23))
- A Snap can be taken in the browser too, agents read its marks and words, and it can be marked
  fixed and reopened. (moorage#7040, [#26](https://github.com/herki18/moorage-next/pull/26))

## Installation and updates

- Moorage Next has its own name, installation and service beside T3 Code.
  ([#1](https://github.com/herki18/moorage-next/pull/1))
- The desktop app, built from source, keeps its own data and never opens the official T3 Code's.
  (moorage#7001, [#3](https://github.com/herki18/moorage-next/pull/3))
- Moorage Next publishes its own server releases for Linux and Windows. A server installed from them
  updates itself, and an update that does not start is undone, Moorage Next's own databases
  included. (moorage#7027, [#5](https://github.com/herki18/moorage-next/pull/5),
  [#8](https://github.com/herki18/moorage-next/pull/8),
  [#10](https://github.com/herki18/moorage-next/pull/10))
- In the browser, Moorage Next and its dev version have icons you can tell apart. (moorage#7036,
  [#15](https://github.com/herki18/moorage-next/pull/15))
- A dev version can run as its own service beside the installed one, filled with examples to try
  (`scripts/moorage-next/dev.sh`). (moorage#7024, [#7](https://github.com/herki18/moorage-next/pull/7))
- Moorage Next merges all of T3 Code's updates; [MOORAGE.md](./MOORAGE.md) explains how.

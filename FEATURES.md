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
- The top bar says which Product or Project you are in and narrows the pages to it. Each browser
  tab keeps its own. In the thread sidebar it narrows the list the way T3 Code's machine filter
  does, and the two apply together. (moorage#7010, Story 10239,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- Pull requests and Issues show only the repositories you want to see; a fork's original starts
  hidden. The phone apps hide the original too but can't choose yet. (moorage#7011,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- A pull request is never opened on a repository picked only by a remote's name. When a checkout's
  remotes name a fork and its original and no default is set, opening one is refused with how to
  choose, instead of going to the original. The default counts whatever other remotes the checkout
  has, and two defaults are refused too. (Bug 10005,
  [#35](https://github.com/herki18/moorage-next/pull/35),
  [#89](https://github.com/herki18/moorage-next/pull/89))
- Get the code clones a Project onto a connected computer you choose, into its code folder by
  host/owner/name, on the Project's branch, then runs setup (the repository's t3.json setup script,
  else the Project's setup command) and shows its output. Progress and Cancel are live, failures
  say why in plain words with Try again, and a folder that already holds the repository can be
  used as it is. (Story 10011)
- Each computer has one default checkout of each Project, kept with the Products: the first one
  made or found there. A new thread under a Project (sidebar, shortcut, command palette, project
  page, a Work Item's Work on it) starts in it, on the computer in view, else one that has the code,
  else the primary one. Under a Product with several Projects it starts in the one in view, else asks
  which; Projects without code are offered there and under All too. With no code yet, the thread
  gets it and shows Cloning; the server keeps its first message and sends it once the code is there,
  even if the page reloads. New threads start from the Project's branch. The phone apps start
  threads in a checkout, and don't get a Project's code yet. (Story 10012)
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
- A new thread in a Project starts in a fresh folder of its own: T3 Code's worktree of the Project's
  checkout, on a new branch from the latest base branch, in the folder this computer keeps
  worktrees in. When the remote can't be reached it starts from the last version downloaded, and
  the setup card says so. The Workspace menu says Fresh folder, and Continue in starts a thread in
  another thread's folder. Threads in folders of no Project start as in T3 Code. Settings >
  Worktrees turns it off per computer or project. It can also make full copies instead of
  worktrees, in `threads/` inside the code folder; that is still being tried out, and a full copy
  stays until it is deleted. A Project's page lists them. A failed setup script offers Start anyway,
  on the phones too. (Story 10196)
- Deleting a thread names everything that would go with its folder: changes, also ones hidden from Git,
  commits that are not pushed, stashes, a merge or rebase that is not finished, work in submodules,
  other worktrees that need it, and files and folders Git ignores, such as `.env`. What can't be
  checked is said to be unknown, and a folder that changed since the question is kept. (Bug 10595)
- A download of a Project's code that a restart cut off can be tried again, from its own banner or
  from the thread that waits for it, whose first message is then sent. (Bug 10596)

## Work

- Work Items, Milestones and Goals are kept on Moorage Next's own server, in a shape Moorage's items
  can be copied into. New Work Items and Milestones get numbers of 10000 and up; copied ones keep
  their numbers. (moorage#7033, moorage#7047, [#13](https://github.com/herki18/moorage-next/pull/13),
  [#28](https://github.com/herki18/moorage-next/pull/28))
- A pull request linked to a Work Item is followed on its forge, wherever it was merged. Once it
  merges, a Story or Bug whose acceptance lines all have landings in it moves to Merged by itself,
  ready to be marked Done. (Bug 10007, [#37](https://github.com/herki18/moorage-next/pull/37))
- Work merged straight into the Project's branch counts too. When the Project names a branch its
  repository does not have, the repository's own default branch counts instead. (Bug 10197,
  Bug 10461, [#46](https://github.com/herki18/moorage-next/pull/46))
- Merged work that does not work goes back to In progress with your reason, on the web, on the phone
  or by an agent you ask, and is Merged again once new work lands. (Bug 10463)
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
  Accepting is one click, with no words needed. An agent that takes on an item nobody accepted is
  told to get your yes before it builds. (moorage#7037, Story 10001, Bug 10462,
  [#16](https://github.com/herki18/moorage-next/pull/16),
  [#31](https://github.com/herki18/moorage-next/pull/31))
- An agent plans an Epic or a Feature with the items under it. You or an agent can move a Story or
  Bug under another Feature, or a Feature under an Epic, after it is filed. (Story 10000,
  [#30](https://github.com/herki18/moorage-next/pull/30))
- A Feature or Epic is marked Done on the web, on the phone or by an agent once everything under it
  is finished. Before that it is refused, and the message names what is still open. (Bug 10472,
  [#89](https://github.com/herki18/moorage-next/pull/89))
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

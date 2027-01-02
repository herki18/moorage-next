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
- Instructions for agents, written once on a Product or a Project in Settings. Every thread in the
  Project's repository gets both, whichever model runs it: your own message comes first, then the
  Project's, then the Product's. Earlier versions stay and can be brought back, and a thread's
  details show word for word what its agent was told. Agents can suggest new text; it counts only
  once a person approves it. A removed Project gets its instructions back when its repository
  is added again. (Feature 10589,
  [#98](https://github.com/herki18/moorage-next/pull/98))
- A thread whose agent suggested new instructions says so above the message box and opens the
  suggestion with one click, and the Product and Project menus count what waits. The phone apps have
  no screens for instructions, so they don't say it. (Story 11795,
  [#145](https://github.com/herki18/moorage-next/pull/145))
- Suggested instructions are decided in the chat, as skills are: the notice opens them in a window
  there, and a yes or no you type in that thread is enough, on the phone too. A yes from before the
  suggestion, to another text or in another thread does not count. (Story 11825,
  [#155](https://github.com/herki18/moorage-next/pull/155))
- The top bar says which Product or Project you are in and narrows the pages to it. Each browser
  tab keeps its own. In the thread sidebar it narrows the list the way T3 Code's machine filter
  does, and the two apply together. (moorage#7010, Story 10239,
  [#2](https://github.com/herki18/moorage-next/pull/2))
- Instructions written on a Product or Project also reach threads on computers this server is linked
  to with full access, and stay there while it is away. Settings > Products says which computers have
  them. (Story 10593, [#98](https://github.com/herki18/moorage-next/pull/98))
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
  used as it is. (Story 10011,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- Each computer has one default checkout of each Project, kept with the Products: the first one
  made or found there. A new thread under a Project (sidebar, shortcut, command palette, project
  page, a Work Item's Work on it) starts in it, on the computer in view, else one that has the code,
  else the primary one. Under a Product with several Projects it starts in the one in view, else asks
  which; Projects without code are offered there and under All too. With no code yet, the thread
  gets it and shows Cloning; the server keeps its first message and sends it once the code is there,
  even if the page reloads. New threads start from the Project's branch. Both phone apps list the
  Projects without code where a new task picks its project and get the code the same way, asking for
  the computer when several are connected. (Story 10012,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- A Project's settings list each connected computer with its checkouts of the Project and its
  default, with Get the code where it has none. Make default picks another checkout there. Remove
  only forgets a checkout: its folder, files and threads stay, and its threads show under All
  instead of the Project. A forgotten checkout comes back with Bring back, or with Get the code's
  Use it on its folder. Forgetting a computer's default leaves it with none until one is chosen or
  a new checkout is made. Not on the phone apps yet. (Story 10013,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- Agents on the server that keeps Products read where a Project's code is (`project_checkouts`:
  each computer, its checkouts and its default) and get it onto this computer or a linked one
  (`project_get_code`), the way Get the code does. Only a full-access turn may clone; others are
  told why. A computer that is not linked to the server cannot be read or cloned onto by an agent.
  (Story 10014,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- A new thread in a Project starts in a folder of its own: T3 Code's worktree of the Project's code, on
  a new branch from the latest version of the Project's branch, whatever branch the Project's folder
  itself is on. This is T3 Code's own Workspace setting, saved as New worktree on each folder that is a
  Project's code, also on one that was there before; Settings changes it per project. When the remote
  can't be reached the thread starts from the last version downloaded, and the setup card stays and
  says so. The
  Workspace menu's Continue in starts a thread in another thread's folder. A failed setup script offers
  Start anyway, on the phones too. (Story 10196,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- Deleting a thread asks one question for the thread and its folder: Cancel, delete the thread and keep
  the folder, or delete both. It names what would go with the folder: changed files, also ones hidden
  from Git, commits on no branch, a merge or rebase that is not finished, work in submodules,
  worktrees inside it, and files and folders Git ignores, such as `.env`. What can't be checked is
  said to be unknown, and a folder that changed since the question is kept. (Bug 10595,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- A Project whose own folder is left on another branch than its delivery branch says so: a sign beside
  its name in the breadcrumb, the branch in the breadcrumb's menu, and on the Project's settings page
  how far behind it is, with Put back on main. That refuses, and says why, while an agent works there
  or anything in the folder is not saved. The branch it was on stays. The phone apps say it, with the
  same Put back, in a computer's settings under Source control & issues. (Bug 10645,
  [#108](https://github.com/herki18/moorage-next/pull/108))
- A thread that an agent starts from another thread gets a folder of its own too, by the same Workspace
  setting, unless the agent asks for the shared one. (Bug 11800,
  [#147](https://github.com/herki18/moorage-next/pull/147))
- Every agent that works in a Project, on linked computers too, is told its delivery branch and opens
  pull requests into it. A change reaches open threads with their next message. (Story 11826,
  [#154](https://github.com/herki18/moorage-next/pull/154))
- A Project's setup command that is changed, added or emptied reaches the folders the Project already
  has, on a computer that was away once it is connected with an app open. A setup somebody changed on
  one computer stays, and so does one the repository brings in its `t3.json`. One that was only
  deleted there comes back; turn off that it runs in new worktrees instead. (Story 11826,
  [#154](https://github.com/herki18/moorage-next/pull/154))
- A folder that becomes a Project's code goes by the Project's name in the app, unless you named it.
  ([#108](https://github.com/herki18/moorage-next/pull/108))
- A download of a Project's code that a restart cut off can be tried again, from its own banner or
  from the thread that waits for it, whose first message is then sent. (Bug 10596,
  [#108](https://github.com/herki18/moorage-next/pull/108))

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
- Agents on every linked computer use the same Work Items, skills and instructions, kept on one main
  server. Each change shows the computer, thread and agent it came from, and a yes counts where you
  typed it. While the main server is off, agents carry on and say what wasn't recorded. The map of
  environments marks the main server. (Story 11766)
- The main server backs up Work Items, skills, Products and their instructions every day, keeps 14
  backups, and sends the newest to one linked computer with full access, or later if that one is off.
  Settings > Products and the phone apps say when and where, and warn when it fails. A command puts a
  backup on a new server ([how](docs/user/restore-backup.md)). (Story 11768,
  [#142](https://github.com/herki18/moorage-next/pull/142))
- Agents read, file and update Work Items, and accept, reject or mark one Done when you ask.
  Accepting is one click, with no words needed. An agent that takes on an item nobody accepted is
  told to get your yes before it builds. An agent that another agent started decides on an item only
  with your own words for it, and the item's history shows them and who passed them on.
  (moorage#7037, Story 10001, Bug 10462, Bug 11463,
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
- Items named in an agent's questions and plans, and in another item's description, rules and notes,
  show as the same chips, on the phone too. An item opened from another one leads back to it.
  Holding a chip on a touch screen tells its status and title. The phone shows an item's notes.
  (Story 10469, Story 10470, Story 10471, [#95](https://github.com/herki18/moorage-next/pull/95))

## Skills

- Skills for agents, written once and kept with every version: a text, reference files, scripts,
  pictures and any other files, up to 5 MB together.
  Each belongs to everything (shared), a Product or a Project, and is on, only on request, or off for
  Everywhere, a Product or a Project. A Project can stay on an older version.
  (Story 10241, [#100](https://github.com/herki18/moorage-next/pull/100); Stories 10660 and 10661,
  [#109](https://github.com/herki18/moorage-next/pull/109))
- Every thread gets its Project's skills whichever agent runs it, and hears when one it has read
  changed. Nothing is committed to the repository. A repository that is no Project gets none.
  (Story 10242, [#100](https://github.com/herki18/moorage-next/pull/100))
- Agents read skills and suggest new ones or changes. A person sees what would change, what can run
  and who asked, and approves or rejects; no agent can approve on its own.
  (Story 10243, [#100](https://github.com/herki18/moorage-next/pull/100))
- A yes in the chat publishes what the agent there just suggested, and the skill's history keeps your
  words. What can run commands needs a click instead: a notice in that chat opens the suggestion.
  (Story 10662, [#109](https://github.com/herki18/moorage-next/pull/109))
- The menu shows how many suggestions wait, a skill opens on its suggestion, and new web addresses,
  downloads and installs in it stand at the top, with how many projects it reaches.
  (Story 10640, [#109](https://github.com/herki18/moorage-next/pull/109))
- The Skills page edits all files of a skill, keeps unpublished drafts, compares and restores
  versions, and takes in folders and zips.
  (Story 10244, [#100](https://github.com/herki18/moorage-next/pull/100))
- `$` in a message picks a skill. A thread's details show which skills its last turn had and what the
  next one gets. The phone app reads skills, turns them on and off, restores versions and decides on
  suggestions; adding and editing stay on the web. The Nitro phone app only picks them in a message.
  (Story 10245, [#100](https://github.com/herki18/moorage-next/pull/100))
- "Skills you already have" lists the skills on the server, in your own folders and in each project's
  repository, one row for each however many agents have a copy. Tick the ones to add. A folder or zip
  with several skills can be imported at once. Where agents get a skill from here, the old copy can be
  hidden from Claude, Codex and OpenCode; its files stay.
  (Story 10642, [#110](https://github.com/herki18/moorage-next/pull/110))
- Skills can be added from a link to a public GitHub repository. A newer version there arrives as a
  suggestion.
  (Story 10598, [#100](https://github.com/herki18/moorage-next/pull/100))
- Threads on computers this server is linked to with full access get the same skills at the same
  versions, also while it is away. Settings > Products says which computers have the current ones.
  (Story 10597, [#100](https://github.com/herki18/moorage-next/pull/100))
- Agents suggest a change when you give them a rule that will hold next time, and say so when a skill
  is wrong instead of working around it.
  (Story 10638, [#104](https://github.com/herki18/moorage-next/pull/104))
- Every agent sees what a skill is for and when to use it, a Project's own skills first. The editor
  shows what is left of a long description where many skills are on.
  (Story 10639, [#104](https://github.com/herki18/moorage-next/pull/104))
- A new skill starts off. A new version can go to one Project first and to all later, and going back
  to an older one also moves the places fixed to the bad one.
  (Story 10641, [#104](https://github.com/herki18/moorage-next/pull/104))
- "Save as a skill" on a thread asks its agent to suggest a skill from the conversation, and a skill's
  page offers to change it with an agent.
  (Story 10644, [#104](https://github.com/herki18/moorage-next/pull/104))

## Subagents

- `/delegate 5 opus high` in a message hands work to subagents: a list offers each account and model
  with the room it has left, and the choice becomes a chip with how many, which model, effort and
  account. Pressing the chip changes them, and agents start exactly that. (Story 10650,
  [#105](https://github.com/herki18/moorage-next/pull/105))
- Subagents can run on any account of a provider: the server spreads them over the accounts with
  room, keeps the thread's own for last, and starts none when all are used up. (Story 10651,
  [#105](https://github.com/herki18/moorage-next/pull/105))
- A line under such a message says how many subagents started, still work and finished, opens the
  list of them, and warns when fewer started or one ran on another model or effort. (Story 10652,
  [#105](https://github.com/herki18/moorage-next/pull/105))
- The phone apps have the same list, chip and line. Changing a chip there means typing it again. Seen
  on an iPhone simulator, not yet on Android. (Story 10653,
  [#105](https://github.com/herki18/moorage-next/pull/105))

## Artifacts

- Each server's Artifacts page keeps the pages, pictures, recordings, websites, files and notes made
  in its threads. They stay when a thread is deleted, and removed ones go to a bin. (moorage#7021,
  [#7](https://github.com/herki18/moorage-next/pull/7))
- A thread lists its artifacts, and any artifact except a website can be attached to a message.
  (moorage#7023, [#7](https://github.com/herki18/moorage-next/pull/7))
- An artifact keeps its earlier versions, takes comments pinned to a spot, and can be shared by a
  link that ends on a date you set or when you switch it off. (moorage#7038,
  [#18](https://github.com/herki18/moorage-next/pull/18))
- Text selected in an artifact beside a thread can be cited in the message, and its open comments
  go into the message with one click. (Stories 11762, 11763 and 11764,
  [#133](https://github.com/herki18/moorage-next/pull/133))
- A page an agent drew can ask: your answers go from its button into the message box, for you to send,
  also in the phone apps. (Story 11773,
  [#136](https://github.com/herki18/moorage-next/pull/136))
- A comment can be about words selected in an artifact, and a side chat can be asked about them.
  (Stories 11774 and 11775, [#136](https://github.com/herki18/moorage-next/pull/136))
- A page drawn again becomes the next version of the same artifact, also under a new title, and two
  versions of a page or a text file show which words changed. (Stories 11788 and
  11789, [#137](https://github.com/herki18/moorage-next/pull/137))
- The list of artifacts stands on the left of the open one, beside a thread and on the Artifacts page,
  with whole titles, versions and open comments. One button hides it. (Story 11801,
  [#143](https://github.com/herki18/moorage-next/pull/143))
- The search finds artifacts by what they say too, shows the sentence around the words, and opens the
  artifact at that place. (Story 11823, [#149](https://github.com/herki18/moorage-next/pull/149))
- A citation from an artifact opens it at the cited words and marks them. (Story 11837,
  [#160](https://github.com/herki18/moorage-next/pull/160))
- Websites and prototypes open from Artifacts, in the app or a new tab, walled off from the app.
  (moorage#7039, [#17](https://github.com/herki18/moorage-next/pull/17))
- A page an agent drew can fill the window or the whole screen, and Fit shows all of it at once.
  (Story 10569, [#85](https://github.com/herki18/moorage-next/pull/85))
- A sketch of a whole screen, such as a game or an app, keeps the size of a desktop page: it always
  shows whole with the same layout, and grows on a big monitor. Also on guest links and phones.
  (Story 10629, [#99](https://github.com/herki18/moorage-next/pull/99))
- Pictures and Snaps an agent made show as thumbnails under its reply. (moorage#7043,
  [#23](https://github.com/herki18/moorage-next/pull/23))
- A Snap can be taken in the browser too, agents read its marks and words, and it can be marked
  fixed and reopened. (moorage#7040, [#26](https://github.com/herki18/moorage-next/pull/26))

## Chat

- Each command and skill in the `/` menu can be turned off in Settings → Slash commands, one by one
  or for everything a search finds. A command that is off still runs, and typing its full name
  brings it back. Commands that repeat another one or do little here start off. On web, desktop and
  both phone apps. ([#101](https://github.com/herki18/moorage-next/pull/101))
- The next prompt an agent suggests also shows after an answer that something else started: a
  helper's result, a pull request update, a finished background task. T3 Code drops those.
  ([#148](https://github.com/herki18/moorage-next/pull/148))
- Where the provider sends no suggestion, a small model writes one from the thread's latest messages,
  also for Cursor, Antigravity and others that never send any. It works only for a thread somebody has
  open, with the thread's own account. Accounts you add in Settings → Threads step in, in your order,
  when that one has less than 20% left or fails; no other account gets the text. "Always a small
  model" leaves the provider's suggestions out. The phone apps have this choice too; the accounts are
  chosen on the web. ([#159](https://github.com/herki18/moorage-next/pull/159))
- "Keep suggesting near the plan limit" in Settings → Threads keeps Claude's suggestions coming until
  the account is used up. Claude otherwise stops when the limit gets close.
  ([#96](https://github.com/herki18/moorage-next/pull/96))

## Installation and updates

- Moorage Next has its own name, installation and service beside T3 Code.
  ([#1](https://github.com/herki18/moorage-next/pull/1))
- The desktop app, built from source, keeps its own data and never opens the official T3 Code's.
  (moorage#7001, [#3](https://github.com/herki18/moorage-next/pull/3)) A computer it adds over SSH
  gets Moorage Next too, or the one already installed there is used. That computer has to run Linux
  x64. (Bug 11466)
- Moorage Next publishes its own server releases for Linux and Windows. A server installed from them
  updates itself, and an update that does not start is undone, Moorage Next's own databases
  included. (moorage#7027, [#5](https://github.com/herki18/moorage-next/pull/5),
  [#8](https://github.com/herki18/moorage-next/pull/8),
  [#10](https://github.com/herki18/moorage-next/pull/10))
- When agents are working, an update no longer has to cut them off. Settings shows what holds a
  downloaded update, and "Finish work, then update" lets running turns finish within a time limit
  while new messages wait and start by themselves on the new version. Each waiting thread says so and
  has "Send now". The server can also do this by itself after an update has waited. On web, desktop
  and both phone apps. (Feature 10202,
  [#94](https://github.com/herki18/moorage-next/pull/94))
- In the browser, Moorage Next and its dev version have icons you can tell apart. (moorage#7036,
  [#15](https://github.com/herki18/moorage-next/pull/15))
- A dev version can run as its own service beside the installed one, filled with examples to try
  (`scripts/moorage-next/dev.sh`). (moorage#7024, [#7](https://github.com/herki18/moorage-next/pull/7))
- Moorage Next merges all of T3 Code's updates; [MOORAGE.md](./MOORAGE.md) explains how.

# Interface

This page is for people who build a screen. [Architecture](architecture.md) explains where the state on it comes from.

Run `bun dev`, open <http://localhost:4400/dev/components> and log in with `snakeden`. That page shows every shared component. The production build leaves it out.

## Add a screen

1. Create the screen in `src/features/<name>` and export it as the default from its file.
2. Add its address to `screens` in [`src/web/routes.tsx`](../src/web/routes.tsx) in one line. Each screen loads on demand.
3. To give it a place in the navigation, add it to `sections` in the same file. A section with `needs` stays hidden until a machine has that capability.

Every screen starts with exactly one `PageHeader`. It names the browser tab, and it takes the focus after a navigation so that a screen reader says where the person is.

Use `useParams` from wouter for the parts of an address. Use `appPath`, `vmPath` and `machinePath` from `src/web/paths.ts` to link to an app, a VM or a machine.

## Read the state

`useDen("apps")` returns one key of `DenState` and draws the screen again when that key changes. Handle its three cases:

| Value       | Meaning                         | Show            |
| ----------- | ------------------------------- | --------------- |
| `undefined` | No system has said anything yet | A skeleton      |
| `[]`        | There is nothing                | An `EmptyState` |
| Entries     | The last known values           | The entries     |

The den sends something every few seconds, and a homelab can have hundreds of apps, so a screen should draw only what is new. In a list of the state, an entry that didn't change stays the same object. A row that costs much to draw, such as `AppRow`, is wrapped in `memo` and gets only what it shows, not a whole `Machine`. How busy a machine and its apps are changes every few seconds, so it has a key of its own, `loads`. `useLoad` returns that of one machine. `useLive("connected")` returns one fact about the connection in the same way.

A long list can open with its first rows and add the others in a transition, as the list of apps does. After Back it needs all of them at once, or the browser can't return to the old place. `cameWithBack()` tells.

A screen does not deal with lost connections. The shell says that the connection is lost and how old the values are. Only what a screen loads by itself can be missing then, and `useIsLost()` tells when to say so. Load it when the number from `useLoadRound()` changes and isn't 0, not when `connected` changes. A break then doesn't call off a request, and what is on screen stays until the next answer.

One break heals as soon as the stream is open again. Three streams in a row that break within 10 seconds are another thing: the shell then says "Connection keeps dropping" and keeps saying it until a stream has lasted 10 seconds. Until then, the page also waits longer before each new try.

`useProblems()` lists what is wrong now, most serious first. One cause gives one entry: an offline machine takes the place of everything that follows from it, and an alert takes the place of the state it is about. Use it wherever problems are shown or counted, so that Home, Activity and the badge in the navigation always agree. It has more than the alerts, for example failed automations. Show the unread count on the Inbox link in the header.

The title of a problem must be enough on its own, because lists and notifications show nothing else. Say in one short line what is wrong with which thing, for example "Prowlarr in Media is stopped" or "Home server has 25 minutes left on battery". Leave out advice that everybody knows, such as to check a cable.

Facts that the title has no room for, such as "12 damaged sectors", belong on the page that the entry leads to:

- Most pages have them already, because they are part of the state.
- Anything else goes into the `text` of the alert. The page of the app shows it. For a machine, that is the row of the disk or the System section, and for a token of the den the connection in the settings. The command line also prints it.
- An alert about a machine opens the section identified by `part`, and one about a disk opens its row. `usePlace` finds the place that the address names after "#". `SectionCard` and `StateCard` take it as `id`.

A device hears "Resolved: " and the title when an alert is over. Where that sounds wrong, give the alert an `endTitle`, such as "Home server is back on mains power".

"SnakeDen's disk is full" is the only notification with a second line. It says that no others arrive, which nobody could know.

## Change something

- `useAction(path)` is for a plain button. It gives `run(body)` and `pending`, and shows a toast when the den refuses.
- `confirm({ title, action, run })` asks first. An app is asked about when the action interrupts it while it runs, so starting never asks. Pass `run` a plain `send(path, body)`. The dialog waits for it and shows its problem. `details` holds a list of what the action touches.
- `load(path)` reads what isn't part of the live state, such as older operations.
- `send(path, body)` is for everything else. It throws a `Problem` with a sentence for people.

When the reply is an operation, a toast tells how it ended, whatever screen the person is on. Only the page of the app, VM or machine itself, the list of automations and the form of one show the result in its place. `useRunningOperation(id)` returns the change that is being made to something now. Give it to `StateCard` or `OperationProgress` to show the steps, and disable the buttons meanwhile. `describeChange(operation)` says how a change ended, in the same words everywhere.

## Choose a component

| For                                          | Use                                                                |
| -------------------------------------------- | ------------------------------------------------------------------ |
| A group with a heading                       | `SectionCard`                                                      |
| One list or an empty page without a heading  | `Card`                                                             |
| Things of the same kind                      | `List` with `ListRow`, in a section without padding                |
| When something in a row happened             | `RowTime` in `trailing`                                            |
| A row that opens to show more below it       | `ExpandableRow`                                                    |
| A list that can get long                     | `ShowMore`                                                         |
| Typing to narrow or search a list            | `SearchField`                                                      |
| Narrowing a list to one of several things    | `Choice`                                                           |
| Narrowing a list with a single button        | `FilterButton`                                                     |
| A list with nothing in it                    | `EmptyState`                                                       |
| The state of an app, a service or a VM       | `StateBadge`                                                       |
| The first card on the page of an app or a VM | `StateCard` with `Fact` entries                                    |
| The same for the system of a machine         | `StateCard` with a `title`                                         |
| What was last done to an app, VM or machine  | `RecentChanges`                                                    |
| A change in a list of changes                | `OperationRow`                                                     |
| Space, memory or processor use               | `UsageBar` with `usage`, `memory` or `value`, and with `parts`     |
| The last hour of a machine                   | `UsageChart`                                                       |
| Everything that is in use on a machine       | `MachineRings`, with one `MachineUsageLegend` on the page          |
| A moment                                     | `RelativeTime`                                                     |
| The picture of an app or bookmark            | `AppIcon`, and with `framed` where pictures stand below each other |
| The state of an app on its picture           | `StateMark`, with the word next to it at least for screen readers  |
| A menu that opens when a finger stays        | `useLongPress`                                                     |
| A link in text to a page of the app          | `TextLink`                                                         |
| What changes in a file, line by line         | `DiffView` with `parseDiff`                                        |
| Something wrong, next to what it is about    | `ProblemNote`                                                      |
| Everything that is wrong now                 | `ProblemList` with `useProblems()`                                 |
| A field of a form, with its label and hint   | `Field`, `Select`, `SwitchField` and `OptionCard` from `form.tsx`  |
| A page with a form that starts a change      | `useChangeForm`, which also asks before somebody leaves            |
| Values that nothing reads anymore            | `OutdatedNote` with `useOutdated(machineId)`                       |
| The same for apps, automations and config    | `AppsOutdatedNote`                                                 |
| An `EmptyState` for one of those             | `NoneLoaded` around it, which knows if it's true                   |
| The result of something the person did       | `toast.add`                                                        |
| An address whose app or machine is gone      | `NotFoundScreen`                                                   |
| Sizes, dates and durations in a sentence     | The functions in `src/web/format.ts`                               |

`src/web/components/ui` holds components from [shadcn/ui](https://ui.shadcn.com) in the `base-nova` style, which builds on Base UI. Add one with `bunx shadcn add <name>`. Some have local changes, such as larger buttons for fingers, so do not overwrite them.

## Look

The app, installed app and demo use a dark background regardless of the device color scheme. Ignore saved theme preferences. Support the system high-contrast setting.

Use a page heading and separate sections with space and dividers. `SectionCard` and `Card` have no border or background by default. Use `variant="panel"` for a distinct item, summary or action. Use `level={3}` on `SectionCard` when it sits under another section heading so the outline and visual size step down cleanly. Use the next heading level for each pool within a machine's **Pools** section.

- The colours are in [`src/web/styles.css`](../src/web/styles.css) and have names for their purpose. Use `text-muted-foreground`, never `text-gray-500`.
- Green marks the main action, the current section and a good result. Amber and red are only for what needs attention, so a healthy homelab looks quiet.
- Red is for what is critical, such as a failed disk, and for the button that stops or removes something. Everything else that is wrong is amber, also a change that failed. What went well some time ago is grey.
- Colour never carries a meaning alone. An icon or a word says the same.
- Screens work from 320 px wide. The sidebar gives way to the bottom bar below 768 px. Check long names and 200% zoom.
- Lay out a row by the width of its section with container queries such as `@3xl:`. With the sidebar open, a tablet has less room for a row than its window suggests.
- Nothing depends on hovering. A tooltip may only repeat or refine what is already there. A control that waits for a mouse, such as the menu on a tile of Home, also appears with the focus of the keyboard, moves nothing, and takes no taps while it's invisible. Another way leads to the same place.
- Nothing depends on a long press either, because nobody sees that it exists. It opens the same as other pages do.
- A contrast theme of the device removes shadows and replaces the colours of backgrounds. The rules at the end of `styles.css` draw a line around what is chosen and what has the focus. Anything else that only a background shows needs a class for `forced-colors`.
- Everything that can be tapped answers on at least 44 by 44 pixels on a touch screen. The components in `ui` do this by themselves, some of them with an invisible edge.
- The Back button of a phone closes what lies over the page. The question of `confirm` and every `DropdownMenu` do this by themselves. Anything else that opens over a page calls `useCloseOnBack`.
- A page with something typed that isn't saved calls `useLeaveQuestion`. It asks before a link, the search or Back leaves the page. It can't ask when the session ends, so such a page keeps what was typed until the person has logged in again.
- Everything works with the keyboard. A button with only an icon has an `aria-label` that names what it acts on.

A panel that stays open next to the page, like the logs of an app, sets the CSS variable `--docked-panel` on the root element to its width. The shell then leaves that room free.

## Navigation

Use the bottom bar on narrow screens and in short landscape windows so that all sections remain reachable. The sidebar starts collapsed on tablets. Save the width that you choose on tablets separately from the desktop setting. Use the same linked tabs for Settings and machine pages. In Settings, use General for the profile, device, dens and shared services. Use Access for login and command-line access. Group the notification devices, categories and ntfy topics under Notifications. The home den only shows the general settings available there.

When a tab changes, preserve focus on the selected link. When you open a different page, focus its heading. For a direct link to the ntfy topics, focus the topics section after it loads. In a confirmation with a long list, scroll the contents between the question and its buttons.

In **General**, the **Dens** section lists each den's role and host. **This den** marks the one you opened. Select the other den to see its connection details. From the main den, select **Manage home den** to open its machine's **System** tab. If you haven't set up a home den, select **Add home den** and choose an online machine that can run apps. Confirm on its **System** tab.

Use **Notifications** to check the ntfy connection. Select **Details** for a connection test. The **Topics** section below the connection lists the subscriptions.

Open **Machines** to check status and resource usage, then select a machine to see its overview.

Open **Storage** to compare usage across machines. Each file system or pool shows its mount path and type when available. Check the disk names and health next to the space in use. A file system can have several disks, and several file systems can use the same disk. If the machine hasn't reported which storage a disk belongs to, look under **Unmatched disks**.

Find SMB and NFS shares and snapshot schedules under their file system or pool. A share shows the space it uses only when the machine measured that folder. If a pool or drive is missing from the report, check **Unmatched folders**.

Select a machine heading to open its **Storage** tab or select a row to jump to that item. The mounted device can be a partition such as `/dev/sda1` on the disk `/dev/sda`. Expand a disk under its file system or pool to see its details and available self-tests. If several mounts share the disk, the other rows link to the same controls.

Select **Share a folder** at the top of the machine page to add a share. To change an existing share, find its pool or drive and select the folder under **Shares**. Check **Snapshots** under the same pool or drive for the schedule and the last result. Open **Backups** from the top of the Storage overview.

## Inbox and Activity

Open **Inbox** from the header. The count shows unread messages. Opening a message marks it as read. Select its dismiss button to remove it from the Inbox, or **Clear all** to dismiss all messages, including older pages. These changes apply to every device using that den.

Open **Activity** and choose **Notifications** for message history, **Problems** for current issues or **Changes** for operations. Dismissing a message leaves the history and any unresolved problem available. The Activity badge counts current problems.

## The tiles on Home

Home shows one urgent problem and a link to the full list in Activity. A machine running on battery takes priority because time is limited.

By default, Home uses the configured groups and sorts groups and tiles by name. In the main den, select **Edit Home** to add, rename, remove or reorder sections. Drag a section by its handle or an app or bookmark by its icon. You can also select the section or tile with the keyboard or by tapping it, then choose its position. Removing a section moves its items to the section named in the confirmation.

Use **Add link** to add a website or a local service. Enter a name and an HTTP or HTTPS address without a username or password. Choose the section and position. To change or remove a saved link, select it in **Edit Home**.

Select **Save layout** to share links and their positions across devices. If another device saved changes first, reload the editor. **Reset layout** restores the configured groups and moves saved links to **Links**. Reset discards unsaved edits.

Render each section in order with three or more columns based on the available width. Use the same order for the keyboard. Wrap names and reserve the second line for state changes or problems. Use Apps to read descriptions.

A tap or a click opens the app. `TileMenu` has everything else: the state of the app, the way to its page, and its actions.

- With a mouse or the keyboard, a button with three dots appears on the tile and opens it as a menu.
- With a finger or a pen, a long press opens it as a sheet at the bottom.

Both show the same list. Both decide by the pointer and not by the device, so a laptop with a touch screen has both. `:hover` can't tell them apart: it also counts a finger, and before the browser looks for what the finger has hit. Screen readers find the button at any time. For the finger, the browser's own menu for links stays away. For the mouse, it stays as it is.

Nobody has to know about the menu to get to the page of an app. The list "Apps", the search and the page of the machine lead there, and so does a tap on the tile of an app that is stopped or offline.

A long press on a link opens the browser menu. Use **Edit Home** to rearrange links.

## Pictures

The app icon component (`AppIcon`) puts dark icons on a light background. If the site blocks access to the image pixels, the component adds a thin light edge.

The mark is `src/web/icons/mark.svg`. After a change to it, copy the paths to `src/web/components/mark.tsx` and run `bun scripts/make-icons.ts`.

### Resource usage

Home and Machines use the same rings for the processor, memory and each pool. Show the percentage in the center. Below each memory or storage ring, show the space used and total capacity. Label each pool with its name. A machine without pools reports file systems instead. Use a dash while waiting for a reading. Home hides rings for offline machines. Machines shows the last known storage readings with the offline status.

Use `UsageBar` for details on other screens. [Resource categories](../src/web/usage-parts.ts) determine the order and colors of both rings and bars. With `withAmounts`, the amounts appear below the bar. In a compact display, put the legend above the charts and include each amount for screen readers and forced colors. Flag a nearly full disk with an icon and the word "full".

## Write text

- Don't start a sentence, a title or a label with "It", "What", a vague "This", "Here's" or "There is". Name the thing, or leave the words out: "25 minutes left on battery". Short questions such as "What changed?" are fine. `scripts/texts.test.ts` finds the texts that begin like this, also in what the den and the machines send, in the command line and in the scripts that install SnakeDen. It leaves out comments, logs, and what only `Error` says.
- Write short, plain sentences in sentence case. Use contractions. Leave out jokes, exclamation marks, emoji and "we".
- Where SnakeDen has its own word for something, use that one. They are in [Architecture](architecture.md#fewer-concepts-than-the-tools-underneath). Common technical words such as port, container, network and DNS are fine, and better than a roundabout phrase.
- Name a button with a verb and an object: "Restart app". In a row of actions for one named thing the verb is enough, if the accessible name has the object.
- Start a toast with the fact and add one useful detail: "Jellyfin restarted", "Took 12 sec."
- Give the same thing the same name everywhere:

  | For                                             | Write                                             |
  | ----------------------------------------------- | ------------------------------------------------- |
  | The moments that a folder or a VM can return to | snapshot                                          |
  | The same for an app, with its version           | earlier state                                     |
  | Where backups go                                | place, and "target" only for the word in the file |
  | What a person does to an app, VM or machine     | change                                            |
  | What an app writes while it runs                | logs                                              |
  | What SnakeDen writes about itself               | the log of the machine, or the server log         |
  | The program on a machine                        | SnakeDen's program                                |
  | To get into SnakeDen                            | log in                                            |
  | To get into anything else                       | sign in                                           |
  | A value that didn't arrive                      | couldn't be loaded                                |
  | A disk without room                             | free up space                                     |
  | Something that ended for good                   | anymore                                           |
  | What nobody expected                            | Something unexpected went wrong                   |

- In an error, say what failed and the one thing to do. Do not list causes.
- The main button of a long form is on the left below the last field, and others follow it. On a phone it's as wide as the page. Dialogs have it on the right.
- Ask a question in a dialog and let the button name the action: "Stop Jellyfin?", "Stop app". Add a sentence only when the action cannot be undone or takes something else along.
- In an empty state, say that it is empty and offer the action that fills it, if there is one.
- Describe a setting in one sentence.
- Do not reassure, and do not explain how things work inside.

## The page of a machine

Use **Overview** for machine status and running apps. Use **Storage** for file systems, disks, pools and shared folders, including snapshot schedules. Use **System** for updates and machine settings. A warning on a tab marks a problem. A dot marks a pending update or restart.

Link directly to the relevant part of a machine with `machinePartPath`, `storagePath` or `diskPath`. Pool links use `poolPath`. Existing bookmarks such as `/storage#server/tank` open the pool on the machine's **Storage** tab. When you go back, focus returns to the row that opened the detail.

`machine.system` is what the machine says about itself. It is missing until the machine has reported once, for example right after the den has started. Each card shows the change that belongs to it, so the steps of an update are next to its button. `useMachineChange(machine)` tells what runs and whether anything can be done.

- Call the program on the machine "SnakeDen's program", never "agent".
- Send back what the person saw: `updates.available.id`, `bootId`, `previous.id` and the apps from the question. The den decides whether it is still true.
- `isUp(app)` decides which apps the question before a restart names. The den counts with the same function.
- Link alerts about apps and VMs to their detail pages. Link backup alerts to **Backups**. For problems with a pool, share or snapshot schedule, open the relevant section on the machine's **Storage** tab. For other machine problems, open the section where you can resolve the problem.

The page that adds a machine keeps the name in its address. The command isn't kept anywhere, because it holds a secret. After a reload, one click makes a new one, and the one before stops working.

## Without a connection

The service worker keeps the app's files on the device, one cache per version. A page always gets its files from the version it came from, so an update never mixes two versions. The new version waits until the person chooses "Reload app" or closes every window of the app.

The browser looks for a new version when a window opens or comes back to the front. A window that stays in front hears of one from the den: after the first state, each event stream sends an `app` event that holds the version of the web app that the den serves. `scripts/build.ts` computes it from the files, so an update of SnakeDen that changes nothing in the web app offers nothing. When it differs from the version of the page, `src/web/version-watch.ts` looks for the new service worker up to four times within 45 seconds, and again with a later stream. Where the browser keeps no app, for example in a private window, the same message offers a plain reload. An older den sends no `app` event, and an older page ignores it. The development server has no version.

The page never reloads for a new version by itself.

"Reload app" moves every open window, in this order:

1. The new service worker puts its page into a cache that the old one looks at first, and asks all windows to reload. They get the new page from the old service worker.
2. Five seconds after a page of the new version has started, the new service worker takes over.
3. The files of the old version are deleted.

A window with something typed that isn't saved asks first. If the person stays, it keeps the old version and offers the new one again.

The windows don't wait for step 2, because Chromium can leave the new service worker waiting for half a minute or longer while the old one is busy. It must not come before step 1 either: Chromium can then end the old service worker while a file is still on its way, and the page stays blank.

If a window misses all that and later needs a file that is gone, `loadPart` in `src/web/pwa.ts` reloads it. It does the same when a file didn't arrive, for example because a phone changed networks. Asking for the file again isn't enough, because Chromium can remember the failure for as long as the page is open.

On a first visit there is no service worker yet, and the app itself may not arrive. `src/web/first-load.ts` is a small script of its own that `scripts/build.ts` puts at the top of the page. It reloads the page once, and if that didn't help, it says "Couldn't open SnakeDen" with a button. Both use `reloadOnce`, so together they reload once in ten seconds at most. If the small script doesn't arrive either, the page stays blank.

The den answers 404 for a missing file in `/assets`. With the page as the answer, a service worker could keep it in place of a script, and the app would stay broken until the next version.

The service worker never touches `/api`. The last known state is in the browser's local storage. Logging out and an ended session both remove it, in every tab. Logging out also turns notifications off on the device and closes the ones that are still on screen, but only once the den has answered. Without a connection, the person stays logged in and nothing changes.

Use `recall` and `remember` from `src/web/storage.ts` for anything else that the browser should keep. They never throw, although the browser can be out of space or refuse to store anything.

While developing, the service worker runs but keeps nothing. Use `bun run build` and `bun start` to try the app offline.

## The demo

`bun run build:demo` writes the whole app to `dist-demo` as a page without a server. It has the pretend homelab, and everything in it can be clicked and changed. Any web host can serve the folder at any address, also in a frame that allows only scripts. The page asks no other host, and a new visit starts anew.

It runs the real den, not a copy: `src/demo/platform` stands in for the parts of Bun and Node that a browser doesn't have, and `src/demo/page.ts` leads the requests of the app to the den in the page and keeps its address there. When the den begins to use another part of Bun or Node, the build names it, and `scripts/build-demo.ts` needs something in its place. The line above the app has what nobody can do in the app itself, such as taking a server offline. That comes from `src/drivers/sample/trouble.ts`, for tests as well.

The build gets the pictures of the apps from their host. Without a connection, the demo shows letters. No other build has any of this. `e2e/demo.spec.ts` clicks through the built page.

## Tests in a browser

Install Chromium once with `bunx playwright install chromium`. Run `bun run test:e2e` to build the app and test the sample system at desktop and phone sizes. Tests share a den, so avoid relying on changes made by other tests. Use `speakForDen` to control the replies a page receives.

Add new screens to the list in `e2e/accessibility.spec.ts`. The tests use [axe](https://github.com/dequelabs/axe-core) to check accessibility. Separate checks cover system high contrast and the area you can tap on each control. The shared component gallery is available only on the development server. Use `e2e/development.spec.ts` to check the gallery, including text contrast when you hover over a button.

## The logs of an app

An app can write hundreds of lines per second, so the log view follows four rules:

- New lines are drawn five times per second at most, however many messages arrive.
- Lines are kept in chunks of a hundred. New lines only change the last chunk, and the browser skips the chunks that are out of sight. A list that draws only the visible lines would be a little faster, but the browser's own search and text selection would miss the rest.
- The page keeps the newest 5,000 lines. While a person reads further up, the page does not change at all. New lines wait outside, also 5,000 at most.
- A log line has no number. After a lost connection, the page asks for the last lines again and leaves out the ones it has, by time, service and text.

`bun scripts/measure-logs.ts` builds the app and measures the log view with 500 new lines per second, on a desktop and on a phone with a processor that is four times slower. Pass another number of lines as the first argument.

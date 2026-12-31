# Using the EmberMesh web flasher

For node owners. You can install EmberMesh or [other firmware](#flash-other-firmware), back up a node, restore a backup, erase a node's data,
and (nRF52840 boards) update the bootloader. You can also change a node's settings and use a serial
terminal. You need desktop Chrome or Edge and a USB data cable.

Read [Before you start](#before-you-start) once. Then go to the section for what you want to do.
To only get the firmware files, see [Download the firmware](#download-the-firmware).

## Before you start

- Plug the node in directly. A cable that only charges will not work.
- Close anything else that uses the node: serial monitors, other tabs of this site, other flashers.
  Only one program can hold the node's port.
- Keep the node plugged in until a run finishes. Never unplug it during a write. Leave the page open
  too: the browser asks before you leave it during a run, and leaving stops the write part way.
- Take a backup before you change a node that matters. A backup holds the node's identity (its
  private key) and, on most boards, its contacts. See [Back up](#back-up).
- Pick a release in the **Release** box at the top right. The page starts with the newest final
  release, marked **(latest)**. Release candidates are for testing: tick **Show release candidates**
  to list them too. A selected candidate has a yellow **Release candidate** label. While there is no
  final release, the candidates are listed without the tick. Another badge says **Manifest signed**
  when the page has checked the release's signature. If it says **Manifest rejected**, do not use that
  release. See [security.md](security.md).

## Connect a node

1. Under **Which board do you have?**, choose your board. All boards are on the page, grouped by
   maker. **Search** narrows the list by name, maker, chip or short name such as `v4r8`; capitals,
   spaces and punctuation do not matter, and Enter chooses the highlighted best match. **Used last** shows the
   boards you chose recently in this browser. **Hide untested boards** leaves out the
   [untested](#untested-boards) ones.
2. If the page shows **Before you connect**, read it: it lists what to check on that board. Then
   choose **Connect**. The
   page reads the node and shows what it found: the node's ID, what firmware it runs, the flash size.
   Nothing is written yet, and the node goes on running its app (an ESP32-S3 with other firmware waits
   until you are done, see [below](#esp32-s3-xiao-esp32-s3)). (An nRF52840 shows only what its USB
   port says; the action's first dialog shows the rest.) If the node is not in the browser's list,
   open **The node is not in the list**.
3. Choose a tab: **Install**, **Back up**, **Restore**, **Erase**, and **Recover** (ESP32-S3 and
   nRF54L15) or **Bootloader** (nRF52840). The tabs appear once the node is connected.

**Disconnect** closes the connection and stays on the board. **Change board** closes it and goes back
to the list. Beside each action, **Flash map** opens a picture of what the action reads, writes or
erases, and on Install, **Checks before anything is written** lists what the page verifies.

Every action starts with a dialog that shows what the page found and asks you to confirm. Read it:
check that the ID is the node you mean.

What the browser asks you to choose depends on the chip.

### ESP32-S3 (XIAO ESP32-S3)

The other ESP32-S3 boards in the list work the same way; see the table below for what differs.

One picker: **Choose port**. Choose the USB Serial/JTAG device. The page may ask once more when
you start the next action after a restart. Connect reads the chip, then restarts the node so it runs its
app again.

On a board that uses the chip's own USB (all but the Heltec V3), Connect does not restart a node that runs
other firmware, or none: its app may show another port or none, and the page could not reach it to back it
up. It does not restart one with EmberMesh made for another board either. The node waits, off the air, and
the page says so under **Now** (unless nothing is installed on it). A node also waits like this after a
backup or an install that was refused.
It starts again when an install, restore, erase or recover ends, or when you choose **Disconnect** or
**Change board**. After a write that did not finish, or if the page took it for another board, it does not
start by itself. If you close or reload the page while a node waits, nothing starts it: press RST. If a
node does not start, press RST, or unplug it and plug it in.

If an install, restore, erase or recover ends with "and checked, but the board did not restart",
everything was written and checked. Only the restart is missing: press RST.

If the page cannot connect, hold the BOOT button while you plug the board in, then connect again.
This is also what to do when the node runs other firmware that does not show this port.

The six boards below appear in the list once the site has the checks they need (it gets them from an
EmberMesh release). The T-Beam 1W has been tested on hardware, as a companion only. The other five are
[Untested](#untested-boards).

| Board                          | Good to know                                                                                                                                                     | If it does not connect                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Heltec WiFi LoRa 32 V3         | Its USB port is a CP2102 bridge (see below).                                                                                                                     | Hold BOOT while you plug it in.                      |
| Heltec WiFi LoRa 32 V4         | Not the V4-R8: the two are wired differently. Has a power amplifier.                                                                                             | The same.                                            |
| Heltec WiFi LoRa 32 V4-R8      | Not the V4. Has a power amplifier.                                                                                                                               | The same.                                            |
| LilyGo T-Beam 1W               | Has a 1 W power amplifier. With other firmware it may not show its port until you do what the next column says. If it does not start after an action, press RST. | Hold BOOT, press and release RST, then release BOOT. |
| B&Q Station G2                 | Has a power amplifier: `set tx 7`, where a new node starts, is about 27 dBm at the antenna. If it does not start after an action, press RESET.                   | Hold BOOT, press RESET, then release BOOT.           |
| LilyGo T-Beam Supreme (SX1262) | Only the version with the SX1262 radio, not the LR1121. If it does not start after an action, press RESET.                                                       | Hold BOOT, press RESET, then release BOOT.           |

**Antenna first.** On a board with a power amplifier, attach the antenna before you power it. The
amplifier can be damaged without one.

**Heltec V3.** In the browser's list it is **CP2102 USB to UART Bridge**. Many other devices have the
same bridge and the browser cannot tell them apart, so the page always asks, and you should unplug the
others first. If the V3 is not in the list, install the CP210x driver from Silicon Labs; some Windows
and macOS systems need it. The page checks the chip's own ID (its MAC) every time it reconnects.

**Is it the right board?** An image for the wrong board can drive the radio's pins or its power
amplifier wrongly, so the page checks what it can, and refuses when something does not fit:

- The memory (PSRAM) in the chip must be the chosen board's. If it is not, the page stops before it
  reads or writes anything and names the board it looks like. If it cannot be read, the page warns
  and goes on.
- If the node runs EmberMesh, its firmware says which board it was made for. Another board's node is
  not backed up, erased, restored or installed on. Choose the board the page names. If the wrong image
  was put on the node, use **Recover** with the node's own backup.
- If it has EmberMesh's layout but its app does not say which board it is for, or there is no app, an
  install needs a backup from this tab, even for a new node. The **Install** tab says so. **Back up**
  refuses a node whose app does not say its board. An interrupted install or restore can leave the
  right board like that: use **Recover** with the node's own backup. Do not choose a board you do not
  have to get past the check.

A node with other firmware, or a blank one, says nothing about its board. The page cannot tell a V3
from a T-Beam Supreme then, or the V4-R8, the T-Beam 1W, the Station G2, the T-Deck and the RAK3112
from each other. The
**Check the board** line reminds you: look at the board itself.

### nRF52840 (XIAO nRF52840, Heltec T1 and T096, LilyGo T-Echo, RAK3401)

The Seeed T1000-E, SenseCAP Solar Node P1, Heltec T114, Wio Tracker L1, RAK WisMesh Tag and Elecrow
ThinkNode M3 work the same way. They appear in the list once an EmberMesh release that knows them is
out. So does any newer board: the page itself shows each board's name, drive and button steps, so a
board that is missing in this table is still covered.

| Board                  | Bootloader drive               | Bluetooth update name |
| ---------------------- | ------------------------------ | --------------------- |
| XIAO nRF52840          | `XIAO-BOOT`                    | `XIAO_DFU`            |
| Heltec T1              | `HeltecT1`                     | `T1_DFU`              |
| Heltec T096            | `HeltecT096`                   | `T096_DFU`            |
| LilyGo T-Echo          | `TECHOBOOT`                    | `LGTE_DFU`            |
| RAK3401                | `RAK3401` or `RAK4631`         | `3401_DFU`            |
| RAK4631                | `RAK4631`                      | `4631_DFU`            |
| Seeed T1000-E          | `T1000-E`                      | `T1KE_DFU`            |
| SenseCAP Solar Node P1 | `SENSECAP` or `XIAO-BOOT`      | `SCAP_DFU`            |
| Heltec T114            | `HT-n5262`                     | `T114_DFU`            |
| Wio Tracker L1         | `TRACKER L1`                   | `WTL1_DFU`            |
| RAK WisMesh Tag        | `RAK4631`                      | `RTAG_DFU`            |
| Elecrow ThinkNode M3   | `ThinkNodeM3` or `ELECROWBOOT` | `TNM3_DFU`            |

Some boards share a bootloader, so the drive cannot say which one is attached: a XIAO and a Solar
Node, a RAK4631 and a factory WisMesh Tag, and a Wio Tracker L1 and the unsupported L1 1W. The first
confirmation of an action then has a **Check the board** line. Read it and make sure the board you
picked is the one attached.

**Seeed T1000-E.** It has no reset button. The page gets it into its bootloader over USB, from
EmberMesh (a signal on its port, or type `start dfu` in the node's console). The other way in, also from other firmware, is the button: press and hold the device
button, then quickly connect the charging cable twice. The green LED stays solid, and the `T1000-E`
drive appears after 10 to 15 seconds. It can take several tries. To force a restart (a unit stuck in
its bootloader): unplug the cable, press and hold the button, then connect the cable again. It has a
battery, so unplugging alone may not restart it.

**Elecrow ThinkNode M3.** Nobody has tested EmberMesh on this board's hardware yet. It has one
button and no reset button that we know of. The page gets it into its bootloader over USB, from
EmberMesh. The other way in is the button: press and hold it for about 20 seconds, until the drive
appears. To force a restart, press and hold it for about 10 seconds. It has a battery, so unplugging
alone may not restart it. These times are Elecrow's instructions for the stock firmware, and we have
not tested them. The Board-ID of Elecrow's stock bootloader is not known, so with that bootloader the
page asks you to type `UNKNOWN` (see below). Please send us the drive's `INFO_UF2.TXT` with your
report.

Coming from Meshtastic on a ThinkNode M3, run the wipe image once first. Otherwise EmberMesh cannot
open its storage, and the node gets a new identity at every start. **Back up first: the wipe erases the
node's identity, contacts and Bluetooth bonds**, and also its channels and settings. The **Bootloader**
tab offers the file to copy to the drive, if the release has one (see [The wipe .uf2](#the-wipe-uf2)).
Before you connect, the same download is under **Wipe file for this board**.

**A Board-ID the page does not know.** This applies to every nRF52840 board. The page reads the
bootloader's Board-ID from the drive. If it names another board, the page refuses. If the page does
not know it at all, it cannot confirm which board is attached. The first confirmation of an action
then says so and asks you to type `UNKNOWN`. Firmware for the wrong board can damage it or leave it
not starting, so go on only if you are sure which board you have. Until the Board-ID is known, you
can only install images from a release, not a file of your own.

If you cancel there, nothing has been written, but the board stays in its bootloader. The message says
how to start its app again: press reset once, or, on a board without a reset button, force a restart.

With an unknown Board-ID, a restore also refuses to install the app saved in another node's backup.
Install a release first, then restore with **Data only**.

These boards have a bootloader that shows a USB drive. **Connect** asks for one thing: the node's
port (the App port below). It reads only which USB device that is (EmberMesh app, maint tool, other
firmware, or a bootloader), does not restart the node, and does not read the drive. Every action
then starts by restarting the node into its bootloader and reading the drive, to check the board
(its Board-ID, bootloader and device ID). An install asks for the bootloader port and the drive (2
pickers); every other action also asks for the maint port (3 pickers). The pickers have different
jobs:

| Picker                           | What to choose                                                                                                                                                                                                                       | Why                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App port (Connect)               | The node's serial port (EmberMesh, or its bootloader).                                                                                                                                                                               | The page reads its USB ID. When an action starts, it sends the node a signal that restarts it into its bootloader.                                      |
| Bootloader port                  | The port of the bootloader, after the node restarted.                                                                                                                                                                                | The page sends firmware over this port.                                                                                                                 |
| Drive (**Choose the two files**) | The two files of the UF2 drive that appeared, `INFO_UF2.TXT` and `CURRENT.UF2`, selected together. Chrome won't open a drive's root as a folder ("This folder contains system files") on any system, so the page asks for the files. | The page reads the bootloader's name and the node's app from it, and checks it is the board you picked. It only reads; nothing is written to the drive. |
| Maint port                       | The port of the "EmberMesh maint tool".                                                                                                                                                                                              | To read or write data, the page puts a small tool called maint in place of the app for a minute. It then puts your app back.                            |

Chrome remembers ports you have chosen, so on later runs some pickers do not appear.

If two nodes of the same kind are plugged in, the page may ask you which one to use, or refuse because
it cannot tell which was checked. Unplug the other one and run it again.

If the node runs other firmware, its port is not listed. Double-tap its reset button (on the Heltec
T1, double-click the power button; on the T1000-E or ThinkNode M3, use the button as described above) so
the bootloader drive appears, then choose the bootloader port. The same applies if no bootloader port
shows up after the restart.

On some boards the page cannot tell the bootloader port from the app port. It then asks "Is the board
in its bootloader?". Answer yes only if the bootloader drive is showing.

### nRF54L15 (XIAO nRF54L15)

One picker: **Choose probe**. Choose the board's on-board debug probe (USB ID 2886:0066). The page
talks to the chip through it over WebUSB. If a probe is already allowed, the picker is skipped.

If the chip's debug access is locked, the page cannot read an ID. Back up and Install are refused.
**Recover** (which erases the whole chip) is the only way in.

## Download the firmware

You can save the release's firmware files to your computer without a node, for example to flash it
with your own tools.

1. Choose your board. You do not need to connect.
2. Open **Download the firmware**. It shows the release the files come from, what each kind of
   file is for, and one row for each role. When a node is connected, the same fold is on the **Install** tab, with the role you chose
   and the roles the page cannot install.
3. Choose a file. The page checks it against the signed release before it hands it to your browser
   to save. If the check fails, it says **Not saved** and why. If you choose another board or release
   while it checks, nothing is saved.

| File          | Button                     | Boards   | What it is for                                                                                                               |
| ------------- | -------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `.uf2`        | USB drive file             | nRF52840 | Copy it to the node's bootloader drive. A node that runs EmberMesh keeps its identity and contacts.                          |
| `-ota.zip`    | Bluetooth or serial update | nRF52840 | An update package for the bootloader, sent over Bluetooth with a phone DFU app or over serial with `adafruit-nrfutil`.       |
| `.ota`        | Update                     | ESP32-S3 | A signed update over WiFi (on a T-Deck also over Bluetooth) for a node that already runs EmberMesh. The node keeps its data. |
| `-merged.bin` | Full image, erases         | ESP32-S3 | An image of the whole flash, written at address 0 with `esptool`. **It erases the node.**                                    |
| `.hex`        | Firmware                   | nRF54L15 | Flash it with a debug probe. Do not erase the whole chip first.                                                              |

**A `-merged.bin` erases everything on the node.** It is as large as the whole flash, so writing it
at address 0 overwrites the identity, contacts, channels, settings, saved WiFi passwords and
Bluetooth pairings. [Back up](#back-up) first. To update a node and keep its data, use
[Install](#install) or the `.ota` file. On a T-Deck, the new identity also makes the message history,
contacts and channels on its microSD card unreadable, for good.

The sensor and KISS roles of ESP32-S3 boards have no `.ota` file, so their only download erases the
node. To update such a node and keep its data, use `cargo xtask flash` (see the
[flashing guide](https://github.com/embermesh-rs/embermesh/blob/main/docs/flashing.md)).

Flash only a file that is named for your board. When you flash a file yourself, the page cannot check
that it fits. A node that runs other firmware may need more steps: see the
[flashing guide](https://github.com/embermesh-rs/embermesh/blob/main/docs/flashing.md).

## Install

Puts a release on the node.

1. Choose the **Install** tab.
2. Choose a **Role**. Only roles that the release lists for your board appear. On ESP32-S3 boards the
   page does not offer the sensor, the KISS modem and the uplink roles (repeater and room server with
   MQTT) yet. A line under the roles names what a release has for your board but the page cannot
   install. You can get those files under [Download the firmware](#download-the-firmware).
3. **Node data**:
   - **Keep identity and contacts** leaves the node's identity, contacts and Bluetooth pairings
     alone. This is the default.
   - **Start fresh** gives the node a new identity and no contacts. It needs a backup from this
     session (see below).
4. Choose **Install** and confirm the dialogs.

The page fetches the file from this site and checks its SHA-256 against the signed manifest before it
writes anything.

**A backup comes first.** The page refuses to install, and tells you to back up, when the node:

- is not running EmberMesh (other firmware, or blank), or
- is an nRF54L15 (always), or
- is being installed with **Start fresh**, or
- has EmberMesh's layout and an app that does not say it is for the board you chose, where that
  board's firmware always does, or no app at all (**This is a new node** does not lift this one), or
- gets an EmberMesh build of your own (below).

A backup taken earlier in the same browser tab counts. Reloading the page loses it. On an ESP32-S3 it
must also match what is on the node now: before it asks you anything, the page compares the partition
table and, unless you install a release that keeps the data of an EmberMesh node, the pairings and
stored data. Erased data does not count as a change, nor does the partition table that an EmberMesh
install wrote, so an install that stopped can be run again with the same backup. A node that ran since
the backup has usually saved something, so back up and then install right after, without disconnecting
in between. If the page says the backup is older than what is on the node,
take a new one.

**On an nRF52840 that can't show that its data is complete**, **Keep identity and contacts** asks
first: open the backup file you saved, go on with what is on the node, or cancel. See
[Unverified data](#unverified-data-nrf52840).

**A new node.** When a backup would be required (and the node is not an nRF54L15), Install shows
**This is a new node: install without a backup**. Tick it and the page skips the backup. It asks
once, before it writes, and says plainly what is at risk: anything on the node now, including any
identity, contacts and settings, will not be saved and may be lost. (With **Keep identity and
contacts**, a new nRF52840 also gets the question above. Go on: it has no data yet.) If the node has no firmware at
all (blank), the confirmation says **This node has no firmware, so there's nothing to back up**. The
box never starts ticked. The box is only on Install: OTAFIX, Restore, Recover and Erase keep their
own rules. The other checks stay: the node's device ID, Keep identity against a file that would
overwrite the data, and the data-window refusals.

If an install stops on a node with no app, the page says the board is waiting in its bootloader with
no app, and to run Install again.

How it installs:

- ESP32-S3: the app goes into the first app slot, the boot slot is reset, and the bootloader and
  partition table go on last, so an install that stops can be run again. Identity and contacts stay
  unless you chose **Start fresh**.
- nRF52840: the file is sent to the bootloader over serial DFU, like a phone's BLE update.
- nRF54L15: written over SWD and read back.

### My own EmberMesh build (unverified)

To install an EmberMesh build of your own and keep the node's contacts, open **Install my own
EmberMesh build** on the Install tab and choose **Use a file from my computer**. For other firmware,
use [Flash other firmware](#flash-other-firmware). **Unverified** means nobody has checked the file:
it is not in a signed release, so the page cannot tell where it came from or whether it was changed.
It can stop the node from working, erase its contacts or expose its keys.

You must tick "I understand this file is not verified and I accept the risk", and the page asks
again before it writes. The page still checks that the file fits your board and refuses it if it
would write over the node's identity and contacts while you chose to keep them. On an ESP32-S3 it also
refuses a file made for another EmberMesh board, and an EmberMesh file that does not say its board when
all of that board's own files do. Back up first. The accepted file types: an ESP32-S3 image, a UF2
for nRF52840, Intel HEX for nRF54L15.

## Flash other firmware

Puts MeshCore, Meshtastic, ZephCore or your own build on a node. The page saves a backup first, so you
can go back. Choose **Other firmware** at the top of the page.

1. Choose your board and **Connect**. This only reads.
2. Choose the firmware file, or drop it on the box. The page says whether it fits your board. Most
   files do not say which board they are for, so check the name.
3. nRF52840 only: keep the bootloader, or install a new one.
4. Type a passphrase for the backup, twice.
5. Read the line beside **Back up and flash**. It says what will happen, or what is missing. Choose
   the button and confirm.

| Chip     | File                                                                    | What happens after the backup                                                                                                                  |
| -------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| ESP32-S3 | The full image. Its name usually ends in `merged.bin` or `factory.bin`. | The image goes on with its own bootloader, and the areas where EmberMesh keeps its data are erased, except where the image writes.             |
| ESP32-S3 | Firmware only, if it fits the partition table on the node.              | Only the firmware is replaced. The rest of the node stays: the new firmware can read the keys and contacts on it, but may not understand them. |
| nRF52840 | The `.uf2` file.                                                        | The areas where EmberMesh keeps its data are erased, then the firmware goes on.                                                                |
| nRF54L15 | The `.hex` file.                                                        | The firmware goes on, then the areas where EmberMesh keeps its data are erased.                                                                |

Only those areas are erased, so keys and passwords that other firmware saved elsewhere may stay in the
flash.

An nRF52840 needs a small tool from an EmberMesh release. If no release is loaded, the button stays
off and the page says so. The other chips need no release.

**The bootloader.** On an ESP32-S3 it comes with the full image. On an nRF52840, **Keep the one on the
node** is the safest. **OTAFIX** and **GDFU** show when the release has them for your board. A new one
erases the whole node, and you press reset twice when the page asks. Keep the node plugged in. If the
node already has that bootloader or a newer one, the run stops before it writes anything. Read
[Update the bootloader](#update-the-bootloader-nrf52840) first, also for what GDFU risks.

**Using a backup you already took.** The page offers the backup in this tab only when the newest one of
this node was saved as a file. If your browser can only download files, a backup from the **Back up** tab
does not count, because the page can't tell whether the file arrived. On an ESP32-S3 it does not count
either after a run that may have changed the node's partition table. The run then takes a new backup.

**Putting the old firmware back.** When the run is done, or stopped after it had begun to change the
node, **Put the old firmware back** restores the backup. If a bootloader update stopped, finish it first.
On an nRF52840 a new bootloader stays. The button is there until you disconnect or close the
page, and only if this page saved the backup in that run. Otherwise, use **Restore** on the Install page with the backup file and its passphrase.

If the page says that a backup is **unverified**, it could not tell whether the node's firmware and data
were complete, so putting it back may leave a part missing.

**If the run stops.** If it stops before the backup file is saved, the new firmware was not installed and
your data was not changed. On an nRF52840 a small tool runs in place of the app while the page reads the
node, so keep it plugged in until the run ends. After the file is saved, the node may be half written: keep it
plugged in and choose **Back up and flash** again, or **Put the old firmware back**. Keep the
**first** backup file, because a later one may hold only a part of the node. If a bootloader update
stopped, the page offers to finish it with your file. When that is done, the page names the backup file it went by, also if you saved it on the
Bootloader tab. If you closed the page, choose the file again, or use **Restore** (or **Recover** on an ESP32-S3 or nRF54L15) with the first backup file.

## Untested boards

Some boards in the list carry an **Untested** mark, in the list and next to the board's name once
you choose it. It means EmberMesh ships firmware for the board, but nobody has yet proven that
firmware on real hardware. **Expect bugs**, and do not install it on a node you rely on. The mark is
a word in an outlined badge, not just a colour, and the warning under the board's name stays on
screen while an untested board is chosen, before and after you connect. Searching for "untested"
finds them all, and **Hide untested boards** leaves them out of the list.

**The acknowledgement.** To install a release on an untested board, tick **I understand this may
have bugs.** on the Install tab. Until you do, **Install** does nothing: choosing it moves you to the
box and says "Tick the box above to install". The page remembers the tick for that board, in this
browser only. It then says "You acknowledged this for <board> on this browser", with a **Clear**
button that forgets it. Every install of a release on an untested board needs the tick, also an
update of a node that already runs EmberMesh. Nothing else is held back: **Back up** and **Restore**
never ask.

**Tell us how it went.** We are looking for testers. After an install on an untested board the page
asks you to report how it went, and a failed install offers **Report this failure**. Both open the
hardware test report form on GitHub in a new tab, with only the board name and the release filled
in. Describe what you did and what happened. Do not put keys, PINs or passwords in the report. The
run log can show your node's ID (its MAC address, USB serial or device ID), its name and public
key, and a GPS position, so remove all of those from the log before you paste it.

## Back up

Reads the node and saves a file. Use it before anything risky.

1. Choose the **Back up** tab.
2. Leave **Encrypt the backup with a passphrase** ticked (recommended). Type a passphrase twice.
3. Choose **Back up and save**. Confirm the dialog.
4. When asked, choose where to save the file.

The page reads everything twice and keeps the backup only if both reads match. When it is saved, the
page shows the file name and its SHA-256. Copy the SHA-256 if you want to check the file later with
`sha256sum <file>`.

**Passphrase rules.** At least 10 characters, typed twice, both the same. Spaces and non-English
characters are fine. If you lose the passphrase, the backup cannot be opened and nobody can recover it.

**Without a passphrase** the file is a plain archive named `...-PLAINTEXT.tar`. Anyone who gets it
gets the node's private key, and nothing proves the file was not changed. Store it like a password.

The file is named `<board>-<last 6 digits of the node ID>-<UTC time>.embackup`.

What a backup contains:

- ESP32-S3: the whole flash (8 or 16 MB, by board). On a node that ran an observer, this includes its
  WiFi password.
- nRF52840: the app, the Bluetooth bonds, `/lfs` (identity, settings) and, on the XIAO and T-Echo,
  the external flash (contacts, channels).
- nRF54L15: the whole app and data area.

### How long it takes

| Board     | Time                                                                                   |
| --------- | -------------------------------------------------------------------------------------- |
| ESP32-S3  | About 55 s for each read of an 8 MB flash (2 minutes for 16 MB), and it is read twice. |
| Heltec V3 | Its USB bridge is slower: an estimated 3 to 4 minutes for each of the two reads.       |
| nRF52840  | About 65 s.                                                                            |
| nRF54L15  | About 35 s.                                                                            |

Keep the node connected the whole time. The page shows a time estimate beside the button; for
nRF52840 it shows "About 2 minutes".

On an nRF52840, the node runs the maint tool during the backup and then gets its app back. If the
last step fails, the page tells you the backup is saved and that you should reconnect the node and
install firmware (or restore the backup).

If the node can't show that its data is complete, the backup is still made. Its name then starts with
`UNVERIFIED-`, and the page says why. Keep any backup file you saved earlier. See
[Unverified data](#unverified-data-nrf52840).

## Restore

Puts a backup back on the node it came from.

1. Choose the **Restore** tab.
2. Choose **Choose a .embackup file**. If it is encrypted, type its passphrase and choose **Open the
   backup**. The page shows what the file holds, which node it came from, and **Same node** or
   **Another node**.
3. Choose what to restore: **Everything** (ESP32-S3 and nRF54L15: the whole flash, as backed up;
   nRF52840: the app and the data, as backed up) or **Data only** (keeps the app that runs now). On
   an nRF52840 the choice shows when the backup holds an app. It starts on **Everything** when the
   node no longer runs EmberMesh (for example it runs other firmware now), and on **Data only**
   otherwise.
4. Choose **Restore** and confirm.

If the file is an `UNVERIFIED-` one, or on an nRF52840 without a complete app lacks a part of the data,
the page asks before it uses it. See [Unverified data](#unverified-data-nrf52840).

Before it writes, the page takes a safety backup of the node as it is now and keeps it in the tab.
That backup is lost when the tab closes. Save it if you want it: use **Back up** first.

On an nRF52840, restore writes the data (external flash, bonds, then `/lfs`) and then puts an app
back. With **Everything** that is the app saved in the backup, sent through the bootloader (DFU).
With **Data only** it is the one already running, or, if the node has none, the one in the backup.
If the node does not start, double-tap its reset button so the bootloader drive appears, then
connect and restore. A T1000-E has no reset button, and we know of none on a ThinkNode M3: use the
board's [button](#nrf52840-xiao-nrf52840-heltec-t1-and-t096-lilygo-t-echo-rak3401) instead.

### Restore onto another node (clone an identity)

A backup holds one node's identity. Restoring it onto a different node gives two nodes the same
identity. Do not run both. The page shows **Another node** and refuses unless you tick "I mean to
clone this identity". It then asks you to type `CLONE`. Use this to move an identity to a new board,
and turn the old board off or erase it.

The nRF52840 ID is only known once the maint tool runs, so the check happens then, before any
write. Recover cannot clone: it only accepts a node's own backup.

### What the file check means

- An encrypted file shows that the passphrase was right and that the file is unchanged.
- A plain `.tar` shows a warning. Its internal checksums cannot prove it was not edited. The page
  asks you to confirm before it restores one.

Neither kind is signed. A restore proves a file is intact, not that it came from you. See
[security.md](security.md).

## Unverified data (nRF52840)

A node's data holds its identity key. If a run stops in the middle, the node may hold only a part of
that data, and nothing in the data itself says so. So the page looks at the app. In every run of this
page the app goes on last, after all of the data. A complete app that the page knows therefore stands for
complete data. **Any other node has unverified data.** The page reads this from the node, not from a note
in the browser: it is the same in a new tab or in another browser.

**A run that stops while it writes or erases data leaves the node without an app.** The page puts none
back then, also not in a later run in the same tab: with an app the node would look complete. The node
waits in the maint tool or its bootloader, and the page says so. To finish, run the same action again (after
a bootloader update, **Finish bootloader update**), or use **Restore** with your backup file. An
[Erase](#erase) that you finish after a reload or a new connection does not put the app back. If you use
**Install** and choose to go on with what is on the node, the app goes on over the data as it is.

The page knows EmberMesh, MeshCore and ZephCore:

- **EmberMesh**: the page finds its name in the app area and checks that the app is there up to its
  end. This also works while the node is in its bootloader.
- **MeshCore and ZephCore**: the page finds the name but can't read where the app ends. It counts them
  as complete only when it saw the app run on this node, right before it read the drive. So unplug any
  other node, let this one run its app, and choose **Connect** without double-pressing reset first. On a
  XIAO nRF52840, LilyGo T-Echo, T1000-E, SenseCAP Solar or Wio Tracker L1 the browser does not list
  MeshCore's port. There the page never sees MeshCore run, so its data always counts as unverified.
  If such a node worked until now, with its own name and contacts, go on with what is on the node.

The data is unverified when the app area is empty, holds the maintenance tool or the wipe tool, holds
half an app, or holds an app or tool that the page doesn't know.

What the page then does:

- **Back up** works as always. The file name starts with `UNVERIFIED-`, and the page says why. The page
  never takes such a backup for a good one.
- **Finish bootloader update**, **Update bootloader** and **Install** with **Keep identity and
  contacts** ask "Is the node's data complete?" before they change the data or the bootloader. You have
  three ways on:
  - **Open the backup file** you saved before the run that stopped. This is the best choice. To finish a
    bootloader update, open the file that the update itself had you save: it is the newest. But if you
    opened a backup file for that update, open the same file again, because the file that the update had
    you save is then only a copy of the unverified node. The page checks that the file is from this node,
    and that data goes on the node. **Install** may learn this only after its safety backup. If the file is
    from another node, it stops there and the node's data stays as it was. The data that was on the node
    before **Install** wrote the file's data is kept in this tab only.
  - **Go on with what is on the node.** Choose this for a new node, or if you have no such file. If a
    part of the data is missing, it stays missing, and the node may start with a new identity. From
    then on the node has a complete app, so **it counts as proven and the page asks no more**. Keep
    the older backup file in case something turns out to be missing.
  - **Cancel.**
- **Restore** puts the file's data on the node, so it needs no question about the node. If the file
  lacks a part, the page says what happens to that part and asks.
- **Start fresh** asks nothing about the data, because none goes back.

**Finish** leaves the question out in one case. If this tab's own bootloader update made a full backup
before it wiped the node, **Finish** in the same tab uses that backup. The same goes for the data you
chose to go on with in that update or in an earlier **Finish**, unless the node was already empty. **Finish**
does so only for the same node, and only while the node holds nothing that differs from the backup.

**An `UNVERIFIED-` file can be restored.** The page first says that the file may hold only a part of the
data, and lets you open another one. A mark inside the file says the same, so renaming it changes nothing.
The mark also says why. If the page only could not see the app run when it made the file, and the node
worked then, the file is good. If such a file holds no identity, the page suggests opening another one.

**What the page can't tell.** The page can't see what other tools do. If you put an app on the node
another way after a run stopped (a UF2 file copied by hand, or an update over Bluetooth or radio), the
node looks complete with only a part of its data. Finish the run on this page instead. If another tool did
put the data right, the page may still say that it is unfinished: choose **Disconnect**, then **Connect**.

**Two nodes of one kind attached at once** look the same to the browser. So unplug every other node first.
Otherwise the other node's app can make this node's unfinished data look complete. When the maintenance
tool runs, the page compares the data on the port with what the drive showed. If they differ, it stops and
says that the drive belongs to another node. It can't tell two nodes apart when:

- the install runs no tool,
- the run ends before the page could compare them, or
- the drive shows no data. That is so for a new node, and also for a MeshCore repeater, room server or
  sensor: their data is where the drive's file does not reach.

If the page then has only the drive to go by, it asks **Is this the right node?** before it sends an app. It
does not ask when it saw this node's app running before, so a port or a drive that you then choose by hand has
to be this node's. It also does not ask before the node's old app goes back, once the data of a backup file is
on the node. A single node gets this question too, once in a run: a new node, a MeshCore repeater found
in its bootloader, or any node found in its bootloader when the install runs no tool. If no other node is
attached, choose **Only this node is attached**.

**Older versions of this page** put the app back after a run that stopped, also over data that was only partly
erased or written. Such a node looks complete here. If a run on an older version of the page stopped on your
node and something is missing since, restore the backup file you saved before that run.

Another program that has no name and fills the space of an older app may be taken for that app. A UF2
file whose copy stopped over an older EmberMesh app may look complete. After a copy that stopped, copy
the whole file again first.

**ESP32-S3 and nRF54L15** have no such check. A restore of the data leaves their app in place, so the app
says nothing about the data. If a restore stops there, run it again with the same backup file. A new
backup made in between may hold only a part of the data, and the page can't warn you.

## Open a T-Deck backup

The T-Deck writes its backups to the SD card as a `.AGE` file, encrypted with a passphrase of eight
words. Choose **Open a T-Deck backup** at the top of the page (or go to `#/backup`; it works in any
browser, not only Chrome or Edge). Pick the file and type the passphrase; spaces and capitals are
fine. The file is opened in your browser tab and is not uploaded.

The page shows how many contacts, channels and messages the backup holds, and offers
`messages.csv`, `contacts.csv`, `channels.csv` and the raw `backup.jsonl`. `channels.csv` has no
secrets unless you switch on **Show channel secrets**. If the backup contains the node's private
key, the page says so; that key is in `backup.jsonl` only. **Close and clear** (or leaving the page)
overwrites the opened data in memory. In a CSV, text that starts with `=`, `+`, `-` or `@` gets a
leading `'` so a spreadsheet does not run it as a formula.

## Erase

A factory erase of the node's data. The node gets a new identity and forgets its contacts and paired
phones. The app stays, so the node starts again straight away. If an erase stops half-way on an nRF52840, the
node has no app. Run **Erase** again to finish. That puts the app back only while the page is still
connected as before. After a reload or a new connection the page no longer has the app: finish the erase, then
use **Install**, or restore a backup that holds an app.

1. Choose the **Erase** tab.
2. Tick what to erase: **Bluetooth bonds**, **/lfs** (identity and settings), and **External
   flash** (contacts and channels) where the board has it.
3. Optional: tick **Also offer to save the safety backup as a file** and set a passphrase. The page
   always takes a backup first and holds it in the tab. This keeps a copy on your computer.
4. Type the last 4 characters of the node's ID, as shown, and choose **Erase node data**.
5. Type `ERASE` in the last dialog.

This cannot be undone without a backup.

## Recover (ESP32-S3 and nRF54L15)

For a node that will not start. Recover erases the whole chip and writes the node's own full backup
back. It does not save what is on the node first.

1. Choose the **Recover** tab.
2. Choose the backup file (and passphrase). It must be this node's own backup and contain the whole
   flash.
3. Choose **Erase the chip and recover**. Type `RECOVER`.

For an nRF54L15 whose debug access is locked, the ID cannot be read until the chip is erased. The
page checks after the erase that the backup is this chip's, and writes it only then. If it is not,
the chip stays blank and nothing is written.

Recover refuses if the chip's erase protection is on.

For an nRF52840 that will not start, use **Restore** from the bootloader instead (see above).

## Update the bootloader (nRF52840)

The **Bootloader** tab replaces the board's bootloader. There are two:

- **OTAFIX**: updates over Bluetooth from a phone nearby. A failed Bluetooth update falls back to
  the bootloader and does not leave the node unreachable.
- **GDFU**: updates over the LoRa radio through a GDFU sender. It has **no Bluetooth updates**, so
  it is for repeaters and not for companions.

**GDFU does not check who made an image.** Anyone in radio range with a GDFU sender can install
firmware while the node waits in GDFU. That firmware could read the node's identity key. Choose GDFU
only if you accept that. Finish an update soon, so the node does not stay waiting.

You see the choice when the release has GDFU packages for your board, or when the drive reports GDFU.
Connect does not read the drive, so at first OTAFIX is selected even on a GDFU node. The run then
reads the drive. If the node runs GDFU and you did not choose OTAFIX yourself, it stops before
anything is written and asks you to choose. Replacing GDFU with OTAFIX stops LoRa radio updates.
Replacing OTAFIX or the stock bootloader with GDFU stops Bluetooth updates. The tab shows the **Installed** and **Pinned** bootloader. If the node
already runs the pinned version or newer, the page says there is nothing to do. If the release has
no package for your bootloader, the tab says so. See [GDFU](#gdfu) for what is different about it.

**This wipes the node.** The new bootloader needs a full erase after the bootloader goes in. Bonds, `/lfs` and
external flash are cleared. The page takes a backup first and will not start without one. If the node
can't show that its data is complete, the page asks for the backup file you saved before it writes
anything. See [Unverified data](#unverified-data-nrf52840).

**Keep the node on USB power until it finishes. Never unplug it.** If power is lost while the
bootloader is being written, the node needs an SWD debug probe to recover.

Steps the page runs:

1. Checks the bootloader's Board-ID, the installed version and the SoftDevice against the package.
2. Backs up the whole node (kept in the tab, saved as a file if you ask).
3. Asks you to confirm the node is on USB power.
4. Sends the updater. The node restarts and copies the new bootloader into place; the page waits a
   few seconds for that.
5. Asks you to **double-press reset**: two presses within half a second (on the Heltec T1,
   double-click the power button). The T1000-E has no reset button: press and hold its button, then
   quickly connect the charging cable twice, until the green LED stays solid. On a ThinkNode M3, press
   and hold its button for about 20 seconds (not tested). Until you do, the node shows nothing on USB.
   This is expected: the update erased the app, and with no app OTAFIX waits in Bluetooth update mode.
   It advertises under its Bluetooth update name (the table under
   [nRF52840](#nrf52840-xiao-nrf52840-heltec-t1-and-t096-lilygo-t-echo-rak3401)). The double-press
   brings the UF2 drive and the bootloader port back. If the drive does not appear, the page offers the
   port chooser and then **Try again**.
6. Asks you to choose the bootloader drive again. It must report the new version.
7. Checks it is still the same board, sends the wipe tool and checks every data area is blank. The
   wipe tool restarts the node into its UF2 drive by itself; if it does not come back, the page asks
   for the double-press again.
8. Writes your identity and contacts back, if you chose that.
9. Installs the app, or, with **No firmware**, sends the wipe tool again.

### GDFU

The steps are the ones above, with these differences:

- **Radio band.** Pick 433, 868 or 915 MHz. Nothing is selected for you. The band must match the
  board's radio hardware, the GDFU sender, and what is legal where you are. The bootloader drive
  does not show the band, so the page cannot check it afterwards.
- **Not tested on this board.** If you see this, tick the box. A failed bootloader install needs an
  SWD probe to recover.
- **No app.** A GDFU node with no working app waits for an update over the LoRa radio, not over
  Bluetooth. It shows no drive or port on USB until you double-press reset. It is not broken. While
  it waits, anyone in radio range with a sender can install firmware on it, so finish the update soon.
- **Same version.** To change only the band, pick the new band and tick **Reinstall to change the
  radio band**. A node with a newer GDFU is left alone.
- **SoftDevice.** The drive must show the right SoftDevice line. If it has none, the page refuses.

To go back to OTAFIX, choose **OTAFIX** on the same tab. It wipes the node like any bootloader
update. This works only on boards where the page offers OTAFIX.

A stopped run is finished with the bootloader it was installing. You cannot choose the other one
until it is finished. One case cannot be finished: a reinstall that stopped while the updater was
being sent. Run **Reinstall to change the radio band** again.

### Stopping at the double-press, and finishing later

You can stop at step 5: close the instruction, or answer **Stop** to **Try again**. The node is not
broken. It waits for an update (OTAFIX: Bluetooth, GDFU: LoRa radio) with the new bootloader, and its
data is still there. The backup from step 2 stays in the tab. With GDFU, finish soon: until you do,
anyone in radio range with a sender can install firmware that could read the node's identity key.

To finish:

1. Double-press reset so the UF2 drive appears (on a T1000-E or ThinkNode M3, the button of step 5).
2. Choose **Connect**. With the bootloader port, the page says the board is in its
   bootloader; it reads the drive only when an action starts.
3. It now offers **Finish bootloader update**. It checks the drive
   reports the new version and backs up the node again. Then it sends the wipe tool, checks the
   data areas are blank, writes your data back and installs the app you choose. If the backup from
   before the update is still in the tab, and the node holds nothing that differs from it, your data
   comes from that backup. Otherwise the page asks for a backup file before the wipe: the one you opened for
   the update, or, if you opened none, the one you saved. See
   [Unverified data](#unverified-data-nrf52840). Finish is offered only when the node runs no app.

If the page was closed after the updater went on, the banner at the top says the bootloader update
did not finish and offers **Finish bootloader update**. It opens the Bootloader tab for that board;
then connect and start it. The page asks for a backup file, so have it at hand: the one you opened for the
update, or, if you opened none, the one you saved.

A GDFU node with no working app waits for a radio update in the same way. Finish its update or
install firmware soon. A node with OTAFIX and no working app (for example after an install that was
cut short) waits in Bluetooth update mode. You can update it over Bluetooth with a DFU app, or double-press reset (on a
T1000-E or ThinkNode M3, the button of step 5) to bring its USB drive back.

Your choices:

- **Also download the backup as a file**: required. The update can stop part way (at the
  double-press, or after the wipe), and the file is the way back if you close the tab. To finish a
  stopped update, open that file when the page asks for it, or on the Restore tab before you start. If you
  opened a backup file for the update, open that one instead.
- **After the wipe**: **Put my identity and contacts back** (from the backup in step 2) or **Start
  fresh**.
- **Then install**: a role, or **No firmware**. With **No firmware** the node ends blank in its
  bootloader: the drive shows and it runs nothing until you install firmware. Use it to hand a board
  on or to start clean with another firmware. The wipe tool stays in place of the app, so the node
  keeps coming back to its UF2 drive rather than Bluetooth update mode. If it ever shows nothing on
  USB, the page says so: double-press reset (T1000-E and ThinkNode M3: the button of step 5) to bring
  the drive back.

### The wipe .uf2

If the release has one for your board, the tab offers **Download ...WIPE-identity-and-contacts.uf2**.
You do not need to connect: before you do, open **Wipe file for this board**.
Dropping this file on the node's bootloader drive erases the node with no browser involved.

**Back up first. The wipe file erases the node's identity and contacts as soon as it runs.** Check the
file name and your board before you copy it to a drive. Do not use it on a node you have not backed
up.

## Update a T-Deck over Bluetooth

`update.html` ("Update over Bluetooth" in the header) sends a firmware `.ota` file to a T-Deck over
Bluetooth, with no cable. It needs Chrome or Edge on a computer, or Chrome on Android; other browsers
get a page that says so. It never touches a USB port.

1. **Connect.** Choose the T-Deck in the browser's list. The first time, your computer or phone asks
   for the T-Deck's Bluetooth PIN. Bluetooth updates need a PIN of your own: if the T-Deck still has
   123456, or was paired while it did, the page tells you how to fix it (Settings, Bluetooth, PIN on the
   T-Deck, then restart it and pair again).
   If the Bluetooth link drops while you are choosing the file (some computers do this), the page opens
   it again by itself, up to three times, and keeps the file you chose (it is checked again on the new
   link). If it cannot, it says
   so and offers **Connect again**, which needs no list. A link that drops during an upload is not
   reopened by itself (see step 4).
2. **Choose the file.** The page checks the file on your computer (it loads the same checking code as
   the other pages, so the first file can take a moment) and asks the T-Deck about its header.
   A file that is not signed with the T-Deck's key, or is not newer than the running version, is
   marked, and the T-Deck will ask you to confirm on its own screen.
3. **Upload.** Cancel is offered while the file is sent. Once the T-Deck is waiting for you, there is
   no Cancel on the page: choose Discard on the T-Deck.
4. **Status.** After a signed, newer image the T-Deck offers Restart now or Later. A lost connection
   during the upload starts again from the beginning; nothing is installed. After **Upload again**, if the T-Deck now
   says the file is older or needs your confirmation when it did not before, the page stops at the checked
   file and waits for you to press Upload.

Add `?demo=1` to the URL (`update.html?demo=1`) for a simulated T-Deck. It cannot reach a real device.

## Configure a node over USB

`configure.html` ("Configure" in the header) changes the settings of a node that already runs
EmberMesh. It has a form for two roles:

- **Repeater:** name, position, owner info, region, transmit power, passwords, forwarding, adverts,
  spam rules and LEDs.
- **Companion:** name, time zone, region, transmit power and, on a board with WiFi, the WiFi network.
  The phone app does the rest.

A room server, sensor, observer, KISS modem or other firmware has no form here. The page says so and
offers the terminal.

1. **Connect.** Press **Connect** and choose the node. If it is not in the list, use **Show every
   serial port**. Connecting only reads: the page asks the node for its role, board and settings, and
   hides a setting that the node does not have.
2. **Edit.** A changed field shows what it was. A field with a mistake says what is wrong. The page
   does not know the highest transmit power of every board: the node refuses a value that is too high,
   and the page then shows the limit.
3. **Review changes.** The page lists each old and new value, says which ones need a restart, and shows
   the exact commands, with passwords as stars. Nothing has been sent yet.
4. **Save to the node.** The page sends the changes one by one and reads back each value that the node
   can show. It stops at the first one that the node refuses, and lists what was saved and what was
   not sent. What was saved stays saved. If the cable comes out during a save, plug the node in again:
   the page reads the settings and says what was saved and what was not. It does not keep passwords,
   so it lists the ones to type again. If the node does not answer at first, your other changes stay in
   the form, and the page reads the node again before it saves anything.
5. **Restart the node.** Region and WiFi changes start after a restart. So does the transmit power of a
   companion; a repeater uses a new transmit power at once. The page restarts the node, waits for it,
   and checks whether it is transmitting. If the node does not come back by itself, the page asks you
   to choose it again. The page asks the node how long it has been running, so it also notices a
   restart that you did yourself.

A new node does not transmit until you choose a region. Replace a repeater's default admin password
before you put it up: the default is public. The page sends passwords before the region, and warns you
in the review and before the restart when you set no admin password or when guest access is open. It
cannot read the admin password, so it gives the same warning for a repeater that waits for a restart
when you connect. It does not stop you. The form can set or replace a guest or read-only password, but
not remove one.

**Transmit power** is the setting of the radio chip. A board with an amplifier puts out more than the
number says. **Coordinates** are rounded to 6 decimals, as the node keeps them. A **frequency** can have
at most 3 decimals, because the node shows no more.

The app link over WiFi has no password. Anyone who can reach the node on that network can use it as the
app does.

If another node comes back after the connection was lost, the page says so, reads that node, and
discards the changes you had not saved.

**Templates.** On a repeater, **Save as template** saves the settings in the form as a JSON file, and
**Load a template** fills in the form of the next repeater. Nothing is sent until you review and save.
A template holds no passwords, name, position, owner info or transmit power, so set those on each
node.

Unsaved changes stay in the form while you use the terminal. The page warns you before you leave it.
After a terminal command that can change a setting, the page reads the settings again before it shows
the form or a review.

Add `?demo=1` to the URL (`configure.html?demo=1`, or `configure.html?demo=1&role=companion`) for a
simulated node. It cannot reach a real device.

## Serial terminal

"Terminal" in the header (`configure.html#terminal`) shows what a serial device prints and sends what
you type. It works with any serial device, not only EmberMesh. It shares its connection with the
Configure page.

- **Speed** is 115200 for EmberMesh and MeshCore. Another device may need another speed. Pressing
  **Connect** here sends nothing.
- The up and down arrows bring back earlier commands. Commands that hold a password are not kept.
- Commands that wipe or stop the node, remove something, open an access, or show a password or key need
  a second Enter. A second Enter or click within half a second does not count. When the connection
  ends, the command line is cleared.
- Passwords and keys that you type are shown as stars. A key or password that you ask the node to show
  appears on the screen only, until you disconnect. **Copy** and **Save log** leave it out. From such
  a command until 30 seconds after its reply they leave out every reply, because a reply can come late.
- Terminal colours are left out.
- A copy or a saved log can still hold node names, positions and messages. Look through it before you
  share it.
- The terminal keeps the last 2000 lines.

Only one program can use a serial port at a time. Disconnect here before you use the Install page or
another tool.

## If you closed the page in the middle of a run

When you load the page after a run did not finish, a red banner shows at the top: "A restore on
&lt;board&gt; did not finish". It names the step that was running. The banner only appears in the
browser tab session that was running (a reload keeps it; a new browser session does not).

What to do:

1. Plug the node in and choose **Connect**. The page reads what state it is in (an nRF52840 shows
   its USB port; the action's first dialog shows the rest).
2. If it did not start, put it in its bootloader (ESP32-S3: hold BOOT while plugging in; nRF52840:
   double-tap reset; on a T1000-E, which has no reset button, hold its button and connect the cable
   twice; on a ThinkNode M3, hold its button for about 20 seconds; or, while EmberMesh still runs on
   either, let the page restart it or type `start dfu`).
3. Use **Recover** (ESP32-S3) or **Restore** (nRF52840) with your backup file, or **Install** to put
   firmware back.

If the node shows as running the maint tool ("a backup was interrupted"), connect, then finish the
restore or install an app. The page can't tell then whether the node's data is complete, so it asks for
your backup file. See [Unverified data](#unverified-data-nrf52840).

A backup held only in a tab is gone once the tab closes. Keep your saved backup file. If the banner
says a backup did not finish, nothing on the node was changed: connect and run it again.

Press **Stop after this step** in the run panel to stop a run. It stops between steps, not in the
middle of one.

## Troubleshooting

The page shows an error code in parentheses at the end of a message, for example `(E_DECRYPT)`. Quote
it when you ask for help.

**"Use Chrome or Edge on desktop".** Your browser has no Web Serial. Use desktop Chrome or Edge.

**No port is listed.** The node may run firmware that does not show up here, or the cable has no
data lines. On an ESP32-S3, hold BOOT while you plug it in (a Heltec V3 may need the CP210x driver).
On an nRF52840, double-tap reset so the bootloader drive appears (T1000-E and ThinkNode M3: see
**Double-tap reset** below).

**"The chip stopped answering".** The port is still there, but no answer came from the chip. Try again.
If it happens again, use another cable or USB port, and no USB hub. A Heltec V3 slows its connection
down by itself and starts the step again: an install then takes a few minutes, a full backup much
longer. The run log says so when it happens.

**"This node runs an EmberMesh image made for ..." / "This is not a ...".** The board you picked is not
the one attached, or the wrong image was put on it. See
[Is it the right board?](#esp32-s3-xiao-esp32-s3).

**Double-tap reset.** Press the reset button twice quickly, within half a second. The Heltec T1 uses
a double-click of the power button. The T1000-E has no reset button: press and hold its button,
then quickly connect the charging cable twice. On a ThinkNode M3, which has no reset button that we
know of, press and hold its button for about 20 seconds. The bootloader drive appears. This is how you
reach a board that runs other firmware or does not start.

**An nRF52840 with OTAFIX shows nothing on USB.** With no working app, OTAFIX waits in Bluetooth
update mode and advertises as `<BOARD>_DFU` (for example `T1_DFU`). That is safe. Double-tap reset to
bring its drive back (on a T1000-E or ThinkNode M3, use the button, as above), or update it over
Bluetooth with a DFU app.

**An nRF52840 with GDFU shows nothing on USB.** With no working app, GDFU waits for an update over
the LoRa radio. It is not broken. Double-press reset to bring its drive back, and install firmware
soon: GDFU does not check who made an image.

**The page asks you to type `UNKNOWN`.** It does not know the bootloader's Board-ID, so it cannot
confirm which board is attached. See **A Board-ID the page does not know** under
[nRF52840](#nrf52840-xiao-nrf52840-heltec-t1-and-t096-lilygo-t-echo-rak3401). This is expected on a
ThinkNode M3 with Elecrow's stock bootloader.

**"Could not open the serial port" / port busy.** Another tab or program holds the port. Close serial
monitors, other tabs of this site, other flasher pages and any tool such as `cargo xtask` or
`espflash`. Then try again. For an nRF54L15 the message names the probe: close nRF Connect, probe-rs
and other flasher tabs.

**Linux: no permission to open the port.** Add yourself to the group that owns serial ports, then log
out and in again:

```sh
sudo usermod -aG dialout $USER
```

The group is `dialout` on Debian and Ubuntu; other distributions use another name, such as `uucp`
(unverified).

**Linux: the nRF54L15 probe is not allowed.** The browser needs permission to open the probe's USB
device. The firmware repository does not ship a udev rules file for it (there is no
`69-embermesh-probes.rules`). A rule like this is a common way to give a logged-in user access
(unverified; save it as `/etc/udev/rules.d/69-embermesh-probes.rules`, then run
`sudo udevadm control --reload && sudo udevadm trigger`, and replug the board):

```text
SUBSYSTEM=="usb", ATTR{idVendor}=="2886", ATTR{idProduct}=="0066", MODE="0660", TAG+="uaccess"
```

**Linux: the bootloader drive does not show in the folder picker.** The drive must be mounted. Open it
in your file manager first, then choose its folder.

**Windows.** The serial ports of these boards should work with the drivers that Windows installs
itself (unverified). If the nRF54L15 probe cannot be opened, another driver may have claimed it. Close
other tools that use the probe and replug the board.

**The screen stays blank.** EmberMesh does not support the screen of these boards yet: Heltec WiFi
LoRa 32 V3, V4 and V4-R8, Heltec Mesh Node T114, LilyGo T-Beam 1W and T-Beam Supreme, B&Q Station G2,
and Seeed Wio Tracker L1. That is not a fault. The screen stays dark. On the T-Beams, the Station G2
and the Wio Tracker L1 it can also keep an old picture until the board is fully powered off, battery
included. On boards with a supported screen only some roles use it (on the Heltec T1 and T096 only the
companion does), so another role leaves it blank or, on e-paper, showing the last picture.

**"This backup is for X, not Y".** The backup is for another board model. Pick the board it came
from.

**"Wrong passphrase, or the file is damaged" (`E_DECRYPT`).** Check the passphrase. A wrong passphrase
and a changed file give the same message.

**"The passphrase needs at least 10 characters" / "do not match".** See the passphrase rules above.

**"Back up this device first" (`E_NO_BACKUP`).** Take a backup in this tab, then retry. The backups in
the tab may be of another node with the same firmware.

**The page says the maint tool is running.** An earlier run stopped half-way. Connect and finish the
restore, or install an app.

**"Is the node's data complete?"** The page found no complete app that it knows on the nRF52840.

- Did a run on this page stop before it was finished? Then open the backup file you saved.
- Is the node new, or did it work until now with its own name and contacts? Then go on with what is on
  the node.
- Does it run other firmware, such as Meshtastic? Then cancel and choose **Start fresh**. EmberMesh may not
  be able to use its data.
- Does it run MeshCore or ZephCore, and does the browser list its port? Then the page can see for itself:
  cancel, unplug any other node, restart this one so that its app runs, and begin again.

See [Unverified data](#unverified-data-nrf52840).

**"The drive you opened belongs to another node."** Two nodes of one kind were attached: the drive was of one
and the port of the other. Nothing was written to the node's data, but the node on the port now
holds the maintenance tool in place of its app. Unplug the other node, connect this one and run the same
action again. Then install firmware if the node has no app.

**"Is this the right node?"** The page is about to send an app, but it could not check that the drive you
opened, or the port you chose, belongs to this node. Unplug every other node of the same kind, then choose
**Only this node is attached**. A new node or a MeshCore repeater can get this question on its own. If you
choose **Send no app**, the node waits in its bootloader: unplug the other nodes and run the action again.
After a backup or an erase, restore the backup or install firmware instead.

**"This page is open in another tab with a node connected."** Only one tab at a time works on an nRF52840.
Disconnect there, or close that tab.

**The node does not transmit after install.** A new node needs a radio preset before it sends. See
"After flashing" in the firmware repository's `docs/flashing.md`.

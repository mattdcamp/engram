# Alerts on your phone

Engram can put a notification on your phone (or any browser) when a disc needs
you, when a disc is added to the library, and when one fails, without the page
being open. It uses standard Web Push, the same mechanism web apps like
calendars and chat use. It is **off** until you turn it on, and nothing about
Engram changes while it is off.

## Turning it on

1. Open Engram's new interface, **Settings**, open **Notifications** and find
   **Alerts** under Discord.
2. Press **Turn on alerts on this device**. The browser asks whether Engram may
   show notifications; allow it.
3. The device appears in the list. **Send a test** checks that alerts arrive.

Do this on each device you want alerts on. Each one can be renamed or removed.
The **Alerts** switch turns sending off for every device at once, and the
switches under it choose which events send one:

| Event | Example |
|---|---|
| A disc needs you (review needed, a question before the rip, held before the rip) | "Battlestar Galactica S1 disc 2 needs you" · "3 tracks to check" |
| Added to the library | "Battlestar Galactica S1 disc 2 added to the library" · "S01E05-E08 (4 episodes)" |
| Failed | "Inception failed" · "Disc unreadable." |

Tapping an alert opens the disc: its review for one that needs you (or the
quick-approve screen, below), its History page otherwise. A later alert for the same disc replaces the earlier
one.

## Quick approve from the alert

Off by default. Turn on **Quick approve from the alert** (under **A disc
needs you** in the Alerts box) to add a disc to the library from its alert
with as few taps as possible.

When a disc needs review and one tap could add it, its alert says so ("6
tracks ready to add, 1 skipped. Tap to check.") and tapping it opens a short
screen for that disc: what it is, each track that will be added, each one that
will be skipped and why, an **Add to library** button and **Open full
review**. The button does exactly what the review page's approve-all does.

It follows the review rules:

- An episode already in the library is skipped (the library keeps its copy)
  and listed under Skipping. The tap is your approval of that skip. Nothing is
  ever replaced from here: replacing stays on the full review, beside the
  comparison of the two copies.
- A film already in the library is not added from here; the screen sends you
  to the full review.
- A disc with anything that wants a look is refused with a short reason and a
  link to the full review: a track to choose, a low-confidence or unmatched
  match, two tracks on one episode, a failed rip, an unknown season, a runtime
  warning, an unconfirmed identity, a box-set film named from its length, or
  nothing new to add. Such a disc gets the usual alert, which opens the full
  review.
- The server decides, both when the screen opens and again on the tap. The
  tap sends what the screen showed; if the disc changed in between, nothing is
  added and the screen shows it as it is now.

On a computer (Chrome, Edge, Firefox), the alert itself also has an **Add to
library** button: it adds the disc without opening Engram and then shows a
short "added to the library" notification. If the server refuses, or you are
signed out, the quick screen opens instead and says why. Safari on iPhone,
iPad and Mac shows no buttons on notifications, so there a tap opens the
screen.

The request uses the browser's own Engram session, like any page. The alert
carries only the disc's number, never a key or token. With the built-in
sign-in on and the session expired, the screen goes through the sign-in and
comes back to the disc.

With the setting off, alerts are exactly as before.

### iPhone and iPad

iOS only delivers push to web apps added to the Home Screen. In Safari, tap
**Share**, then **Add to Home Screen**, open Engram from the new icon, and turn
alerts on from Settings there. Settings says so when it is opened in Safari.

### If you said no

If notifications were blocked, the browser will not ask again, and a web page
can't open the system's or the browser's settings for you. The Alerts box says
where to allow them on the device you are using:

- iPhone or iPad: the Settings app, Notifications, Engram, Allow Notifications.
- Chrome or Edge: the icon left of the address, Notifications, Allow. For the
  installed app: the menu in its title bar, App info, Settings.
- Safari on a Mac: Safari, Settings, Websites, Notifications. For the app in
  the Dock: System Settings, Notifications, Engram.
- Firefox: the icon left of the address, remove the Blocked mark.

Engram looks again when you come back to it (or press **Check again**); no
reload is needed.

## How it works

- The first time alerts are turned on, the Engram server makes a VAPID key pair
  (P-256) and keeps it in its database, in its own table. The public half is
  what your browser subscribes with; the private half never leaves the server:
  no API returns it, it is not in the settings export, and it is not logged.
- Turning alerts on for a device registers a small service worker (`/sw.js`)
  whose only job is to show the notification and open the right page when you
  tap it. It has no cache and does not handle page loads, so Engram behaves in
  the browser exactly as before. Removing the device unregisters it.
- The browser gives Engram a subscription: an address at its vendor's push
  service plus two keys for encrypting messages to it. Engram stores these as a
  device.
- When an event happens, the server encrypts a short message (title, one line,
  the page to open) for each device (`aes128gcm`, RFC 8291), signs the request
  with its private key (RFC 8292), and POSTs it to the push service, which
  delivers it to the device. Sending never holds up a disc: it runs in the
  background with a short timeout.
- If the push service says a subscription is gone (the app was uninstalled, or
  notifications were turned off), the device is removed. Other failures are
  retried with growing gaps.

## What leaves the server

Only the encrypted message, and only to the push service of the browser that
subscribed: Google (`fcm.googleapis.com`) for Chrome and most Android
browsers, Mozilla (`updates.push.services.mozilla.com`) for Firefox, Apple
(`*.push.apple.com`) for Safari, Microsoft (`*.notify.windows.com`) for Edge on
Windows. The push service cannot read the message; it sees that a message for
that subscription came from this server, its size and when. Engram refuses to
send to any other address, so a subscription cannot point the server at a
machine on your network. To add another push service, extend
`ALLOWED_PUSH_HOSTS` in `backend/app/core/web_push.py`.

The VAPID "contact" in each request is Engram's address from **Engram's
address** (Notifications settings) when that is a public `https` address, and
otherwise the project's GitHub page. It is never an email address.

## Behind a sign-in proxy

Nothing extra is needed. Push goes outward from the server to the push
service, and from there to the device; nothing has to reach Engram from
outside. Tapping an alert opens Engram in the browser as usual, through your
proxy's sign-in if it asks for one.

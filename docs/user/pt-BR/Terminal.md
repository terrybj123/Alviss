# The terminal

Alviss can open a terminal in the same dock as the chat. It is a real shell — the same one Terminal.app starts: your login shell, your PATH, your `claude` or `opencode`.

## Opening the terminal

Click **Open Terminal** at the top of the left sidebar, or press **⌘⇧`**. It opens on the right of the note, in the same column the chat uses; opening the terminal closes the chat, and opening the chat closes the terminal. The width is the chat's width — drag the divider to resize it.

The shell starts in your **vault folder**, so `claude` or `opencode` run in the project you are reading.

## One session

The terminal keeps running while you switch to the chat and back. Closing the panel (the **×**, or **⌘⇧`** again) ends the shell.

When the shell exits, the panel says so and offers **Start again**, which opens a new session.

## Text

The terminal uses the same monospaced font, colours and three text sizes as the chat. Its **Aa** button cycles small / default / large for the terminal only; the chat's choice is remembered separately (both start at the small size).

**⌘C** copies the selected text. **Ctrl+C** interrupts the running program, as in any terminal. Paste with **⌘V**.

## Platforms

The terminal is a desktop feature. A phone app has no shell or PTY to attach to.

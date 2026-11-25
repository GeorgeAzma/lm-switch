# How we build things

Read this before changing anything. It explains how the owner works, how they judge design, and the habits that keep iteration short. **It is a living document: when you learn something a future agent needs (a principle the owner states, a mistake worth not repeating, a system you added), add it in the right section, briefly, and delete what has become false.** Keep longer notes per area in `docs/` and lessons in `docs/lessons.md` (append newest last; read it before debugging something odd, since most entries are traps already hit once).

## The owner

The owner works fast and reviews results afterwards. They mostly talk about how things look and feel, not about code. They have guided many projects to a high standard and expect you to reach it without being walked there: principled, intuitive solutions, never generic defaults.

## How to work with the owner

- **Automate; don't ask what you can decide.** Build, install, relaunch, test and commit without checking in. Pick the sensible option, do it, and say what you chose. Ask only for decisions that are really theirs: design direction they reserved, outward-facing actions (push, publish, release, send).
- **When a question is unavoidable, don't stop the work for it.** Ask, then keep doing every other task. Never sit waiting on a build or on the owner while work remains.
- **"Give me suggestions" means text only.** Don't implement anything until they say "implement" or "do it", or pick numbers. When they pick, do exactly those.
- **Finish every task in a message**, including ones sent mid-turn. Keep a list.
- **Open offers aren't declined by silence.** If you asked "Build X?" and they sent a new request instead, X is still open. Build it if it's clearly good, otherwise say it's still waiting. Never drop one silently.
- **Don't ask "which next?"** When approved work remains, take it in backlog order and report at the end.
- **When the owner says something feels wrong, believe it and find the cause.** Don't argue from the code. The feeling is data; the code is a theory.
- **Before changing a subjective look they care about** (glass, glow, a texture, an animation feel), get a reference image or example of what they want. Don't iterate blind on numbers.
- **Verify what matters, say what you didn't.** Check new interactions and looks the owner cares about visually in the running app. Commit small, low-risk changes and say plainly that they're untested. If a UI test misfires twice, stop, say it wasn't verified, and move on.
- **Report like a person:** what changed, what they'll notice, what's left. A few lines. No selling, no bold lead-ins, no tables of features.

## Time and tokens

The owner often runs out of usage, and every second of their waiting counts.

- Grep with line numbers and read slices, not whole files or whole diffs. Don't reread what you've already read this session.
- Batch several changes per build. Run builds in the background and keep coding while they run. Never poll their output or sit in wait loops.
- Test new things together in one launch. Look at small, cropped, scaled-down screenshots, not full-size ones.
- Read only the doc for the area at hand.
- Keep status lines to one line and the final report short.

## Design method

**The standing ask for every UI/UX change, so the owner never has to repeat it:** intuitive, visual, easy to use, and principled. Derive it from first principles: what the user is trying to do, and how people see, move, remember and change their minds. Make it fundamental enough to work with the other systems in synergy, and minimal. When redesigning, start from what the thing is for, not from how the existing app or other apps do it.

Before building a design:
1. State the user's intent in one sentence ("pick a color they saw in the picture", not "use the eyedropper dialog").
2. Find the most direct gesture for that intent, on the object itself if possible.
3. Remove every step, option and word that the intent doesn't need.
4. Check that it uses the same gestures, look and motion as the rest of the app.
5. Ask whether it still needs explaining. If it does, the design isn't done.

**Generic slop to avoid:** settings dialogs full of forms, explanatory grey text under every option, info icons, Title Case labels, "Click to…" tooltips, modes where one continuous control would do, a confirmation where undo would do, copying a convention with no reason in human perception, decorative chrome, numbers invented outside the token scale, and features presented with marketing copy.

## Design principles

These decide most questions.

1. **The content is the product.** Chrome is a cost. Everything else appears where and when it's needed and gets out of the way.
2. **Needing explanation is a design problem.** Before adding a hint or tooltip, make the control self-evident: a picture, a live preview, direct manipulation, a better default, or removing the option.
3. **No grey helper text. Ever.** No info icons, no descriptions under settings, no "click to…" labels. A short tooltip is the fallback. Grey (secondary ink) is for quiet *values or state*, never for instructions.
4. **Sentence case.** "Open recent", not "Open Recent". Names and acronyms keep their capitals. Text the user wrote (file names, layer names) is never altered.
5. **Shortest clear text.** "Layer 5", not "Paint Layer 5". Drop type names, restated context and "Click to". Most controls need no tooltip: if the name says it, leave it out. When one is needed, it's one line a user would say, telling what the name can't ("Huge brushes paint slowly", "Nearest is best for pixel art"). Don't restate the name, and avoid "X, but Y", "…, so …" and "e.g.". A button whose name says what it does gets just the name.
6. **Direct manipulation over forms.** Drag a value on its own label or row. Handles on the object instead of number fields. Typing is a double-click away, in place, with no box. **Right-click resets a value to its default.** Shift drags finer. The wheel over a value changes it too, but a turn of the wheel belongs to the widget it started over, so a page scrolled past sliders keeps scrolling and never changes them.
7. **Show, don't name.** Live previews on the user's real content (effects on the real image, modes as thumbnails of the actual picture, curves as little drawings, themes as swatches, brushes as strokes).
8. **Fewer options, better defaults.** Remove settings nobody should need, but only cuts that lose no function. Merge duplicates. Put an option where its subject is, and also in Settings so it can be found.
9. **Organized by intent, found by search.** Group by what the user wants ("Blur", "Darken"), not by implementation. Everything is reachable from one search (Ctrl+K), including words from other apps. Rank by how well it matches, then by recent use, and let old use fade.
10. **Perceptual controls.** Values move the way people perceive them: sizes by ratios (log), linear quantities linearly.
11. **Stable places, personal content.** Primary controls don't move. Customizing uses the same gestures as using (drag, right-click) and always has a reset.
12. **One undo.** Ctrl+Z also undoes settings and layout changes, interleaved with document steps by time. Prefer undo to confirmation dialogs.
13. **Made for people, not for convention.** A choice needs a reason in how people see, move, remember and change their minds, or in the physics being imitated. "Other apps do it" isn't one, and neither is a rule kept for its own sake. Hands aim roughly, people decide as they go, recognize faster than they recall and learn by repeating. So input may be approximate, anything can be changed after it is done, nothing is asked that the program can answer, and one continuous control beats a set of modes.

## This project

lm-switch: one local OpenAI/Anthropic endpoint over many llama.cpp builds. Python stdlib only; UI is one page in `lmswitch/ui/` with no build step. Run `lm-switch.cmd` (or `python -m lmswitch`), UI at http://127.0.0.1:4545. Architecture is in `README.md`; the UI design is in `docs/ui.md`.

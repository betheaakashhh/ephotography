# Print colour (2.6.0)

Photos on a screen and photos on paper do not look the same. A screen makes light; paper reflects it, and every printer and paper combination has its own idea of "dark", "red" and "white". This page says what ePhotography Studio does about it, how to use it, and what it cannot do.

## The short version

1. **Settings stay off until you choose.** Nothing changes for anybody who does not open **Print → Printer Colour…**.
2. Choose how exports are coloured, import a printer profile if you have one, and print the colour test sheet to see what your printer does.
3. **Export** the sheet as PDF or JPG. The file is converted for your printer.
4. **Print that file with the printer driver's colour management turned OFF**, or send it to a print lab.
5. The **Print button is unchanged.** It prints the plain sRGB sheet through the Windows driver, which does its own colour. Use it as before.
6. **ID photos (passport, visa, PAN and so on) are never colour-adjusted.** See below.

## Why export first, and not use the Print button?

A printer profile only makes sense if exactly one program converts the colours. If the app converted the sheet for the profile and the printer driver then converted it again as if it were sRGB, the print would be wrong, and wrong in a way that is hard to see. The Print button hands the sheet to Windows, and Windows hands it to the driver; the app cannot switch the driver's colour management off from there. So the converted sheet is an *export*: you open the file yourself and choose the printer settings once, with "no colour management" ticked.

## The options

| Option | What it does | Use it when |
|---|---|---|
| **Off** | Exports are exactly what they were before 2.6.0. | You are happy with your prints. |
| **Print lab or shop** | The file is tagged sRGB. The numbers do not change. | A lab or shop prints for you. Most labs convert from sRGB themselves, and the tag tells them what the file is. |
| **Ink-tank printer, glossy photo paper** | A small tone lift (brightness +6). | Epson L-series or Canon G-series on glossy photo paper, driver colour management off. A starting point only. |
| **Ink-tank printer, matte or plain paper** | A little more brightness, contrast and colour strength. | The same printers on matte or plain paper. A starting point only. |
| **My printer profile** | The photo is converted to your printer profile (ICC) with the intent you choose, and the profile is embedded in the file. | You have a profile made for your printer and paper. This is the accurate way. |

The two ink-tank presets are **starting points, not measurements**. Nobody can know what a particular printer does to a particular paper without printing. Print the test sheet, look at it, and adjust the three sliders.

### Tone trim

Brightness, contrast and colour strength. The trim never moves black or white, so paper white stays paper white (no ink) and black stays black. It is applied before the profile conversion, in sRGB.

### Rendering intent and black point compensation (profile option)

- **Relative colorimetric** (the default): colours the printer can make are kept as they are; ones it cannot make are moved to the nearest it can. Paper white stays white. This is the usual choice for photos.
- **Perceptual**: squeezes all colours a little so their differences are kept. Good for very saturated photos.
- **Saturation**: vivid colours, for graphics. Not for portraits.
- **Absolute colorimetric**: also imitates the paper colour, so a warm paper prints a warm "white". For proofing only: it puts a tint on a white background.
- **Black point compensation** (on by default): the darkest colour in the photo is mapped to the darkest the printer can make, so shadows keep their detail.

## Printer profiles (ICC)

**Import profile…** accepts `.icc` and `.icm` files. The app keeps its own copy (in the app's data folder, next to the settings, not in the library), so the original can be moved or deleted. The same profile imported twice is stored once.

The engine checks every profile before it is accepted and refuses, with a message:

- files that are not ICC profiles, are damaged, or are larger than 32 MB;
- **CMYK, Lab and grey profiles.** Only **RGB** printer profiles are supported. Many photo printers (including most Epson and Canon inkjets) ship RGB profiles for exactly this reason: the driver does the CMYK conversion inside;
- scanner and input profiles, and profiles that cannot be used for output.

A monitor or "colour space" profile is accepted with a warning (some papers ship those), but it is not a printer profile.

Where profiles come from: paper makers (Epson, Canon, Ilford, Hahnemühle, Kodak and others) publish ICC profiles for their papers; some labs give theirs; and a profile made for your exact printer, ink and paper (with a measuring device) is the best. A profile for a different printer is only a rough guide.

## Soft-proof

The **Soft-proof** picture shows how a print is expected to look, drawn for your screen: the photo (or a test chart) as it is, next to the same picture as the printer would reproduce it. **Show the paper colour** adds the paper's own white (absolute colorimetric). The proof assumes an sRGB screen. It is a guide, not a promise: your screen and the real paper still differ.

With a printer profile of a smaller gamut you will see saturated colours (pure red, green, cyan) lose strength. That is the printer, and no setting brings them back.

## The colour test sheet

**Save test sheet…** makes one page with two copies of the same chart:

- **A**: plain sRGB values, exactly what a sheet without colour settings holds.
- **B**: the same chart with your settings.

Both are on one sheet, printed in one pass, so any difference is the effect of the settings and not of two different prints. Each chart has a grey ramp (21 steps), a row just below paper white, a row just above black, 12 colours, 8 skin tones, and two gradients to show banding.

How to read it:

1. Print on the paper you really use, at 100% (actual size). With a profile, driver colour management off.
2. Look in daylight, next to the screen.
3. **Near-white row**: the first box you can see against the paper tells you where the paper stops. Boxes before it print as blank paper.
4. **Near-black row**: the first box that is lighter than the black tells you where the shadows start to separate.
5. If B is too dark, raise Brightness a little; if it looks flat, raise Contrast. Save a new test sheet and compare again.

The test sheet is separate from the older **Print calibration page**, which checks the *size* of a print (offset and scale), not its colour.

## Paper-white check

A white wall should print as plain paper. The check reads finished photos only (it changes nothing), takes the median of patches near the edges, and says:

| Result | Meaning |
|---|---|
| **Paper white** | 250 or more in every channel: the printer puts no ink there. |
| **Faint tint** | 235–249: a visible, slightly dirty white on paper. |
| **Grey** | Below 235: the background prints noticeably grey. |
| **Coloured wall** | A coloured background: not judged against paper white. |

It also says what pure white is sent to the printer as with your settings. Anything below about 250 uses a little ink. For ID photos the check judges the photo as it is (colour never applies to them); for regular photos it judges them through the current settings. The check works in sheets (**Colour → Check paper white**) and in **Print colour**.

## ID photos are locked off

Passport, visa and similar rules ask for a plain white background and natural skin tones. So:

- Every built-in size is an ID size, and so is every custom size saved before 2.6.0.
- A custom size is a regular photo only if you turn on **Regular photo (not an ID or passport photo)** in **Settings → Photo sizes**.
- **One ID photo on a sheet turns the colour settings off for that whole sheet.** The sheet editor says so. The sheet is exported as plain sRGB, exactly as before.

The soft-proof, the test sheet and the paper-white check do not change any photo, so they work for everything.

## What was and was not tested

Tested in the repo (automated): the profile checks, the conversion (pixel values against an independent reference), the embedded profile in JPEG, PNG and PDF (the exact bytes; PDF read by `qpdf` and `pikepdf`; a colour-managed viewer renders the embedded profile correctly and an ignoring viewer does not), that sheets without colour settings are byte-identical to 2.5.1 (apart from Pillow's own PDF timestamps), the ID-photo lock, the test sheet layout, the soft-proof and the paper-white check.

**Not tested here: any real printer.** The presets are starting points; the soft-proof assumes an sRGB screen; CMYK profiles are not supported; and the packaged Windows engine was not run in this environment. Please print a test sheet on your own printer and tell us what you see.

## For developers

- Engine: `engine/ephoto_engine/colour.py` (profile checks, tone trim, conversion with LittleCMS through Pillow's `ImageCms`, soft-proof, paper-white check), `icc.py` (a small ICC v2 writer used for the sRGB tag), `pdfout.py` (a minimal PDF writer, because Pillow's PDF writer drops embedded profiles), `colour_test.py` (the test sheet). RPC methods: `colour.inspect`, `colour.softproof`, `colour.check`, `colour.testsheet`, and an optional `colour` object on `sheet.render`.
- Main process: `electron/services/profiles.js` (profile store), `electron/services/colour.js` (soft-proof, test sheet, check, presets), `Library.sheetColour` / `renderSheetColour`, and the `colour.*` and `sheets.colourInfo` API methods.
- Shared: `shared/print-colour.js` (options, presets, the ID lock, and the conversion of settings to the engine's dictionary).
- With `colour` absent or `null`, the engine's output is unchanged from 2.5.1.

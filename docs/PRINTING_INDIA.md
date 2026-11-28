# Printing passport photos in India: standards used by ePhotography Studio

This note collects the official photo rules the app follows and explains how it gets a sheet from screen to paper at exactly the right physical size. Built-in sizes live in `shared/specs.json` and papers in `shared/papers.json`. Studios can add their own in **Settings → Photo sizes**.

> Rules change. Check the current guideline from the issuing office before relying on a value, and update the spec in Settings if it differs.

## 1. Photo sizes

| Use | Print size | Head (top of hair → chin) | Background | Digital upload |
|---|---|---|---|---|
| **Indian passport** (Passport Seva, ICAO-compliant) | 35 × 45 mm | Face fills **80–85 %** of the photo; app default 82 % | Plain white, no shadows | **630 × 810 px**, JPG, ~200 KB or less |
| **India visa / OCI** | 2 × 2 in (50.8 × 50.8 mm) | 25–35 mm (1 to 1⅜ in), head centred | Plain white / off-white | Square JPG. Check the portal's current KB limit; the app defaults to 10–300 KB |
| **PAN card** (Protean / UTIITSL forms) | 2.5 × 3.5 cm | Clear frontal face | Plain light (white is safest) | n/a, pasted on the form |
| **Stamp size** | 2 × 2.5 cm (also 2.5 × 3 cm) | Head and shoulders | White | n/a |
| **Exam forms** (SSC, UPSC, state boards) | 3.5 × 4.5 cm, often with name and date strip | App default 72 % | White / light | Varies by notice; set it per exam |

International sizes are also included: Schengen/UK ICAO 35×45, US 2×2 in, UAE 43×55, Canada 50×70 and China 33×48.

### Passport rules (from September 2025)

Indian missions and Passport Seva accept **only ICAO-compliant photographs** from 1 September 2025:

- Close-up of the full head and top of the shoulders, centred, not tilted. The face covers **80–85 %** of the frame.
- **White** background, even lighting, no shadows on the face or background, no flash reflection, no red-eye.
- Eyes open and visible, mouth closed, neutral expression, looking straight at the camera.
- No glasses (to avoid reflections). Head coverings only for religious reasons, with the face visible from chin to forehead and both edges.
- The digital file must be **630 × 810 pixels**, in colour, and **not altered** by software beyond cropping and background cleanup.

What the app does for this spec:

- Detects the face and measures crown, chin, eyes and head tilt.
- Levels the head (up to the tilt limit) and crops so the head is 82 % of the height, with a 6 % gap above the hair.
- Replaces the background with pure white (#FFFFFF).
- Warns when the head falls outside 80–85 % or when there isn't enough image above the head or below the chin.
- **Online upload copy** exports exactly 630 × 810 px and compresses the JPG under the size limit.
- The colour adjustment sliders default to zero. For passport uploads, leave them at zero or close to it, because the guideline asks for unaltered photos.

## 2. Paper and sheet capacity

Indian studios mostly print on **4×6 in (4R) glossy photo paper**. The most common printers are Epson L-series ink tanks, Canon Selphy, Canon and HP inkjets, and DNP/Mitsubishi dye-sub printers. A4 glossy is common on ordinary inkjets.

How many photos fit per sheet, as calculated by `shared/layout.js`. "Standard" means a 3 mm margin and 2 mm cutting gap. "Borderless" means 0 mm margin and 0 mm gap.

| Photo | 4×6 in standard | 4×6 borderless | 5×7 in standard | A4 standard | A4 borderless |
|---|---|---|---|---|---|
| Passport 35×45 | **8** | 8 | 9 | **30** | 32 |
| Visa/OCI 2×2 in | 2 | **6** | 6 | 15 | 20 |
| PAN 25×35 | 12 | 12 | 18 | 50 | 56 |
| Stamp 20×25 | 20 | 21 | 30 | 91 | 99 |

Customers usually order 4, 6, 8, 12 or 16 passport photos. The sheet editor has quick-count chips for these, plus the sheet's maximum. It also suggests the paper that wastes least. **Align top** keeps the unused part of the sheet in one piece so it can go back into the printer.

To get six 2×2 in photos on one 4×6, use a borderless printer and set margin and gap to 0 mm.

## 3. Resolution (DPI)

| DPI | When to use |
|---|---|
| **300** | Default. Canon and HP drivers and most print labs. |
| **360 / 720** | Epson's native resolution (L-series, SureColor). Avoids driver resampling. |
| **600** | Sharpest on any printer, but the files are larger. |

Each photo is resampled once, from the original pixels to its exact size in mm at the chosen DPI: pixels = mm ÷ 25.4 × DPI. A 35 mm wide photo at 300 DPI is 413 px. Sheets are rendered at full resolution as a JPG (quality 95, with DPI written into the file) or as a PDF whose page size matches the paper exactly.

## 4. Printing at the true size

Most "my photo came out the wrong size" problems happen because the print dialog scaled the image. The app avoids that:

1. **Direct print** sends the rendered sheet to the printer with page size set to the paper, **scale 100 %** (no "fit to page"), and margins set to none. The sheet's own margin already accounts for the printer's non-printable border.
2. **Exported PDF:** print it at **Actual size / 100 %** in your PDF viewer. Never choose "Fit".
3. **Exported JPG:** in Windows Photos, untick "Fit picture to frame". On Epson L-series printers, choose the matching paper (4×6 in / 10×15 cm), set **Borderless** to on or off to match the sheet margin, and set **Expansion** to minimum.
4. **Calibration** (Print view → *Print calibration sheet*): prints 100 mm rulers and corner marks. Measure them, then enter a scale % and an X/Y offset in mm. For example, if the ruler measures 98.6 mm, the scale is 100 × 100 / 98.6 = 101.4 %. The correction is applied to every direct print, so 35 × 45 mm comes out as 35 × 45 mm even when the driver is slightly off.
5. **Cut guides:** choose thin lines in the gaps, crop marks at the corners, or none.

## 5. Colour and paper tips

- Use glossy or satin photo paper (180–260 gsm). Plain paper gives dull, soft prints that offices may reject.
- Keep backgrounds pure #FFFFFF. Off-white tints show up on prints as grey or cream.
- On ink-tank printers, run a nozzle check if white areas show banding.
- Let dye-based ink dry for a few minutes before cutting.

## Sources

- Embassy of India, Manila: [Guidelines for ICAO-compliant photographs for passport applications](https://eoimanila.gov.in//docs/Guidelines_for_ICAO_Compliant_Photographs_for_Passport_Applications.pdf). Covers the 80–85 % face rule, white background, 630×810 px, and ICAO-only from 1 Sept 2025.
- High Commission of India, Gaborone: [Notice: new ICAO guidelines](https://www.hcigaborone.gov.in/docs/1764218847Notice%20_%20New%20ICAO-Guidelines.pdf)
- Embassy of India, Bern: [Guidelines for ICAO-compliant photographs](https://www.indembassybern.gov.in/docs/1764255598Guidelines%20for%20ICAO%20Compliant%20Photographs%20for%20Passport%20Application.pdf)
- Embassy of India, Paris: [Practical guidelines for uploading photo and signature (April 2026)](https://www.eoiparis.gov.in/content/Practical_Guidelines_Uploading_Photo_Signature_29_April_26.pdf). Covers the 630×810 JPG and the ~200 KB upload size.
- Embassy of India, Berlin: [Photo specification for visa / OCI](https://indianembassyberlin.gov.in/pdf/photo-specifiation.pdf). Covers 2×2 in, head 25–35 mm and white background.
- Consulate General of India, San Francisco: [Photo guidelines](https://www.cgisf.gov.in/docs/1553603117PHOTO_GUIDELINES.pdf)
- High Commission of India, Mbabane: [Photo specification for visa, passport and OCI services](https://www.hcimbabane.gov.in/content/1599026320Annexure%201-%20Photo%20Specification%20for%20Visa,%20Passport%20and%20OCI%20Services.pdf)
- Protean (NSDL) e-Gov: [PAN application instructions](https://tin.tin.proteantech.in/pan/cr_imp_instruction.html). Covers the 3.5 × 2.5 cm recent colour photograph.

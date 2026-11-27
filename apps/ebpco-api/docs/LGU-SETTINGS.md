# LGU settings

This system is no longer written for one LGU. Everything that differs between
LGUs is stored in one settings record, edited by an administrator on the Admin
Portal's **Settings** page, and read by every client from the API. Changing
LGUs is a matter of settings, not code.

What is national stays in code: the National Building Code permit types and
their prefixes, BFP and DILG wording, the Philippine time zone (UTC+8), and
mobile-number and postal-code rules.

## What the settings hold

| Group | Fields | Used for |
|---|---|---|
| LGU | `psgcCode` (9-digit PSGC code of the city or municipality) | name, city or municipality, province, region and barangays, all derived from the national list |
| Identity | `systemName` (default `eBPCO`), `tagline`, `shortCode` (2 to 6 capital letters, e.g. `CAS`) | headers, sign-in, emails, the `{LGU}` number token |
| Seal | one PNG or JPEG image, at most 1 MB | sign-in, sidebar, documents, favicon |
| Photo | one PNG or JPEG image, at most 4 MB, optional | sign-in panel and record banners; a plain colour panel when absent |
| Colours | `primary`, `deep`, `accent` as `#rrggbb` | `primary` is buttons and links and must reach 4.5:1 against white; `deep` is the dark end of the sign-in panel; `accent` is the small gold-style text on it |
| Contact | `address`, `phone`, `email`, `website`, `zipCode` (4 digits), `landlineExample` (e.g. `(043) 123 4567`) | footers, letterheads, form hints |
| Offices | one entry per office key below: `name`, `shortName`, `email`, `phone`, `hours`, `address` | department screens, notes such as "Submit it at …" |
| Signatories | one entry per office key: `name`, `title` | default approving official printed on a permit (an officer can still change it per release) |
| Number formats | `permit`, `application`, `orderOfPayment` | see below |
| Forms | one PDF per form key, at most 10 MB each | the blank forms offered for each permit type |

Office keys are fixed, because the workflow depends on them:
`obo` (Office of the Building Official), `zoning` (Planning and Development /
Zoning), `fire` (the local BFP fire station), `health`, `treasury`, `mayor`.

Form keys are the permit type names the portal already uses (e.g.
`Building Permit`, `Electrical Permit`, `FSEC for Building Permit (BFP)`),
plus `checklist` for the documentary-requirements checklist.

### Number formats

A format is literal text with tokens:

| Token | Becomes |
|---|---|
| `{PREFIX}` | the permit type's national prefix (`BP`, `EP`, `FSEC` …); permit format only |
| `{LGU}` | `shortCode` |
| `{YYYY}` / `{YY}` | the year in the Philippines |
| `{SEQ:n}` | the counter, zero-padded to `n` digits (4 to 8) |

Rules: one `{SEQ:n}`; one year token (counters restart every year, so a number
without a year would repeat); the permit format must contain `{PREFIX}`
(counters are kept per prefix); literal characters are `A-Z 0-9 - /`; at most
40 characters once expanded. The defaults are today's numbers:

- permit `{PREFIX}-{YYYY}-{SEQ:6}` → `BP-2026-000001`
- application `E-BPCO-{YYYY}-{SEQ:6}` → `E-BPCO-2026-000001`
- order of payment `OP-{YYYY}-{SEQ:6}` → `OP-2026-000001`

A changed format applies to numbers issued after the change; numbers already
issued keep the form they were issued in. The counters (`document_number_sequences`)
are unchanged.

## Endpoints

Public (no sign-in, cached for 60 s):

- `GET /lgu` → the public settings, shape below.
- `GET /lgu/barangays` → `[{ "code": "041022001", "name": "Aguila" }, …]`, sorted by name.
- `GET /lgu/seal`, `GET /lgu/photo` → the image; 404 when none is set.
- `GET /lgu/forms/:key` → the PDF; 404 when none is uploaded for that key.

Administrators (`staff:administer`):

- `GET /staff/settings/lgu` → the same shape plus `updatedAt` and `updatedBy`.
- `PUT /staff/settings/lgu` → replaces every editable field at once; answers with the new settings. 422 with field pointers when a value is refused.
- `PUT /staff/settings/lgu/seal`, `PUT /staff/settings/lgu/photo` with `{ "fileName", "contentBase64" }`; `DELETE` removes them.
- `PUT /staff/settings/lgu/forms/:key` with `{ "fileName", "contentBase64" }`; `DELETE` removes one.
- `GET /staff/places/regions`, `GET /staff/places/provinces?region=`, `GET /staff/places/lgus?province=`, `GET /staff/places/barangays?lgu=` → the national list, for choosing the LGU.

Every change is audited (subject `lgu-settings`) and shows on the live-updates
feed as the staff topic `settings`, so open portals pick it up.

### `GET /lgu`

```json
{
  "configured": true,
  "systemName": "eBPCO",
  "tagline": "Electronic Building Permit and Certificate of Occupancy",
  "shortCode": "SJB",
  "lgu": {
    "psgcCode": "041022000",
    "name": "San Jose",
    "kind": "municipality",
    "officialName": "Municipality of San Jose",
    "province": { "code": "041000000", "name": "Batangas" },
    "region": { "code": "040000000", "name": "CALABARZON", "short": "Region IV-A" }
  },
  "colours": { "primary": "#1d5fb8", "deep": "#0b2552", "accent": "#ffd166" },
  "seal": { "url": "/lgu/seal?v=3f2a…" },
  "photo": { "url": "/lgu/photo?v=91bc…" },
  "contact": { "address": "", "phone": "", "email": "", "website": "", "zipCode": "4227", "landlineExample": "(043) 123 4567" },
  "offices": { "obo": { "name": "Office of the Building Official", "shortName": "OBO", "email": "", "phone": "", "hours": "", "address": "" }, "zoning": {}, "fire": {}, "health": {}, "treasury": {}, "mayor": {} },
  "signatories": { "obo": { "name": "", "title": "Building Official" }, "zoning": {}, "fire": {}, "health": {}, "treasury": {}, "mayor": {} },
  "numberFormats": { "permit": "{PREFIX}-{YYYY}-{SEQ:6}", "application": "E-BPCO-{YYYY}-{SEQ:6}", "orderOfPayment": "OP-{YYYY}-{SEQ:6}" },
  "forms": { "Building Permit": { "url": "/lgu/forms/Building%20Permit?v=…" }, "checklist": { "url": "…" } }
}
```

`officialName` is "Municipality of X" or "City of X" (the PSGC name already
says "City of …" for cities). `kind` is `city` or `municipality`. For a Metro
Manila LGU, `province` is its district (e.g. "First District"). `seal`,
`photo` and each `forms` entry are `null`/absent when not set. The `v` query
changes whenever the file changes, so a client may cache the URL forever.

### Before an LGU is set up

A new database has no settings. `GET /lgu` then answers
`{ "configured": false, "systemName": "eBPCO", … }` with every other group at
its default and `lgu` null. Writes that need an address (sign-up, profile,
businesses, walk-in intake, record import) are refused with 409
`/problems/lgu-not-configured` until an administrator sets the LGU. The portal
sends an administrator to Settings in that state.

## Addresses

A barangay must be one of the configured LGU's barangays, compared without
regard to case or spacing. City and province must equal the configured LGU's
`name` and province `name`. This is the same rule the system has always
applied, now with the configured LGU in place of a fixed one.

## The national list

`src/modules/places/data/psgc.json` is the Philippine Standard Geographic Code
(PSA), retrieved 2026-11-27 through the psgc.gitlab.io mirror: 17 regions,
81 provinces plus Metro Manila's districts, 1,634 cities and municipalities,
42,046 barangays. To refresh it, run `npm run sync:psgc`, review the diff and
commit. A barangay renamed in a newer PSGC release changes the list the API
accepts; names already on records are left as they were.

## Setting up an LGU

On a new deployment:

1. Run the migrations and seed the super admin (see `deploy/README.md`).
2. Either sign in to the Admin Portal as an administrator and fill in
   **Settings**, or load a prepared preset:
   `npm run seed:lgu -- <path-to-preset>` (settings, seal, photo and forms
   in one step; refuses to overwrite settings that already exist unless
   `--replace` is given). On a server the preset folder is mounted into the
   one-off `migrate` container (`deploy/README.md`, "Setting up the LGU").

A real LGU's preset is kept outside this repository, with the LGU's other
records. The repository carries only `lgu-presets/sample`: a made-up setup of
the Municipality of San Jose, Batangas (PSGC 041022000), settings only, which
the dev servers, `npm run emit:samples` and the tests load.

A preset is a folder holding `preset.json` and the files it names:

```json
{
  "settings": { "…": "the PUT /staff/settings/lgu body" },
  "files": {
    "seal": "seal.png",
    "photo": "photo.jpg",
    "forms": { "Civil / Structural Permit": "forms/Civil - Structural Permit.pdf" }
  }
}
```

`files` and each entry in it are optional. Paths are relative to the preset
folder.

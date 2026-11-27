# LGU presets

`sample/` is a made-up setup of the Municipality of San Jose, Batangas (PSGC
041022000), with settings only and no seal, photo or forms. It is for
development and tests: the dev servers, `npm run emit:samples` and the test
suites load it. Real LGU presets are kept outside this repository, a folder per
LGU holding `preset.json` and the files it names (docs/LGU-SETTINGS.md), and
are seeded from their path with `npm run seed:lgu -- <path>` (on a server, see
deploy/README.md, "Setting up the LGU").

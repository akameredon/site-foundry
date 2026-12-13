# Contributing

Sign in to GitHub, fork the repository and open a pull request.

- Website data format: section 1 of `index.html`. Never break old saved sites.
- Look and layout: section 4 and the `site-css` styles.
- New section type: add it to `BLOCKS`, then add a renderer in `render`.
- Escape all site text with `esc` and pass links through `safeUrl`.
- No outside scripts or fonts: the exported site must stand alone.
- Fonts embedded: Fraunces, Bricolage Grotesque, Figtree (SIL Open Font License 1.1).

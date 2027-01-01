# Building for Kulo

## Host requirements

The offline sandbox renders one HTML file without access to external CDNs or relative assets. Embed styles, fonts, scripts, images and data. Treat page content as untrusted. Insert dynamic text safely.

## Design options

Adapt to the requested audience and format. Consider narrow screens (e.g. 360px), keyboard focus, light and dark themes, `prefers-reduced-motion`, resizing and empty states. Use SVG or Canvas where helpful. The strict `diagram-design` checks apply to dedicated diagram reports. They cannot assess animation or general HTML.

## Choosing checks

Honor execution limits and requested checks. Choose existing checks, authorized native tools or a custom script as needed.

If available, `kulo_artifact` can preview a workspace file offline with `{"action":"preview","path":"index.html"}`. Optional `widths` compare viewports and `motion` samples representative frames. Observed changes alone cannot confirm an interaction. Report relevant errors and what remains untested.

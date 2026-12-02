# cube-typing
Use a Rubik's Cube as a.... keyboard?

## Running

Connecting a smart cube uses Web Bluetooth, so use Chrome, Edge or another Chromium browser.

### Locally

```
pip install -r requirements.txt
python app.py
```

This opens the UI, and twisting the cube types into the page.
To have the cube type into whatever window has focus instead, run `python app.py --system-keys`.
`python app.py --help` lists the other options (`--layout`, `--port`, ...).

### As a static site

```
python build.py
```

This writes `dist/` (`index.html`, `static/` and the layout as `config.json`). Serve that folder from any
static host. Web Bluetooth only works over HTTPS (or on `localhost`), so the host must serve HTTPS.
Use `--layout` to build with a different layout.

Every push to `main` builds and publishes the site to GitHub Pages
(`.github/workflows/pages.yml`, enabled under Settings → Pages → Source: GitHub Actions).

## Other similar projects

https://github.com/ignisco/Smart-Cube-Gaming-Controller

https://www.youtube.com/shorts/NC4P7c2e0Fo

https://www.reddit.com/r/Cubers/comments/1egrz2h/i_made_a_keyboard_out_of_my_smart_cube/
https://github.com/DaniellTa/cubing_typer

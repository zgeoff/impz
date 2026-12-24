# images-and-templates

An operator lists the images an imp can boot, reads which architecture the host's guests run, and
makes a template, an image made from an imp's disk, to create more imps from.

## Sub-features

- image list: `impz images list` lists each image with its aliases, ref, digest and size.
  `images list` gives each image's architecture.
- guest architecture: `system guest-arch` reads the architecture of the guests the host boots, which
  matches the architecture of the images it can boot.
- templates: `impz templates create <imp> <name>` makes an image from the imp's disk, and it shows
  in `impz images list` with the imp as its ref. `impz create --image <template>` boots a copy.
- image build: `impz images build <dir> --name <name>` builds a Dockerfile into an image, and it
  shows in `impz images list`. On `local-kvm` only: stand-in VMs build nothing.

## How a user reaches it

- The CLI, in the `shell` terminal program.
- impd's API, which `images list` and `system guest-arch` call.

## How to drive it

```wringer
bun verify images list
bun verify system guest-arch
bun verify action create-imp --name wv-tpl-src
bun verify terminal start shell
bun verify terminal type --text 'impz templates create wv-tpl-src wv-tpl --human'
bun verify terminal press enter
bun verify terminal wait --text 'imp:wv-tpl-src'
```

- Create an imp from the template with `impz create wv-tpl-copy --image wv-tpl`, and see it
  `running`.
- On `local-kvm`, type `impz images build services/daemon/e2e/fixtures/tiny --name wv-build`, and
  wait for the prompt with `--timeout-ms 100000`, then boot an imp from it with `impz create`.
  Remove it at the end with `impz images remove wv-build`.
- End with `impz remove` on each imp, and `impz templates remove wv-tpl`.

## Gotchas

- A template outlives the imp it came from. Remove it, or the next check sees it in the list.

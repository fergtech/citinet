# Stage 1 — Build the React portal
# $BUILDPLATFORM: the output is static files, the same for every processor, so build it once on the
# build machine's own instead of emulating ARM.
FROM --platform=$BUILDPLATFORM node:20-alpine AS portal-builder
WORKDIR /portal
COPY package.json package-lock.json* ./
RUN npm install --legacy-peer-deps
COPY index.html tsconfig.json vite.config.ts postcss.config.mjs ./
COPY public ./public
COPY src ./src
# scriptGenerator.ts embeds the hub-owner helper scripts at build time (Vite ?raw imports
# of ../../../scripts/hub-tools/*), so the portal build needs them in this stage too.
COPY scripts/hub-tools ./scripts/hub-tools
# Bake in the production registry URLs so the bundled portal can reach
# the Vercel registry API even when served directly from the hub container.
ENV VITE_REGISTRY_URL=https://raw.githubusercontent.com/fergtech/citinet-registry/main/registry.json
ENV VITE_REGISTRY_API_URL=https://citinet.cloud/api/registry
RUN npm run build

# Stage 2 — Production API image with portal bundled
# Node 20+, not 18: open-graph-scraper (the /api/public/og link-preview proxy)
# relies on the global `File`, which Node 18 doesn't have -- every preview
# request failed with "ReferenceError: File is not defined".
FROM node:20-alpine
WORKDIR /app
# libheif-tools provides the `heif-convert` CLI server.js shells out to for
# HEIC/HEIF uploads (iPhone photos) -- Alpine's package links against
# libde265/x265, so it actually decodes real (HEVC-encoded) device photos.
# The npm `sharp` package was tried first and rejected: its prebuilt
# binaries bundle libheif *without* an HEVC decoder (patent licensing), so
# it recognizes HEIC as a format but fails to decode every real iPhone
# photo, and building sharp from source against Alpine's system libvips
# isn't viable either -- sharp 0.34.x needs libvips >= 8.17.3, Alpine's
# repos only have 8.15.3. See convertHeicUpload's comment in server.js.
# imagemagick generates the small preview thumbnails server.js serves for
# ?thumb=1 requests (getOrCreateThumbnailKey) -- npm `sharp` was already
# rejected above for HEIC, and reusing it here would hit the exact same
# libvips-version wall, so this shells out to `convert` the same way HEIC
# conversion shells out to `heif-convert`.
RUN apk add --no-cache libheif-tools imagemagick
# The lockfile is copied and installed with `npm ci` so image builds are reproducible and
# fail loudly if package.json and the lockfile drift apart.
COPY api/package.json api/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
# Every top-level api/*.js file gets copied in -- including the Vercel-only
# functions (registry.js, blog-sync.js, cert-broker.js), which is fine: they're
# never require()'d by server.js so they're just inert bytes in the image.
# The glob only matches files, not directories, so api/node_modules (installed
# fresh above, not from the host) and api/seed/ (dev-only, deliberately never
# shipped) are untouched by construction rather than by remembering to
# exclude them.
COPY api/*.js ./
# Hub-owner helper scripts, served at /api/tools/<file> so existing hubs can install them.
COPY scripts/hub-tools ./hub-tools
COPY --from=portal-builder /portal/dist ./dist
EXPOSE 9090
USER node
CMD ["node", "server.js"]

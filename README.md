# AniFam Website

AniFam frontend plus Node.js API and HLS media proxy. The frontend is deployed to GitHub Pages; the API/media backend runs separately on Render Free.

## Live URLs
- GitHub Pages: https://offtamil3-max.github.io/anifam-website/
- Backend health: https://anifam-api-backend.onrender.com/api/v1/health

## Architecture
GitHub Pages hosts the static website. Render runs `server.mjs`, including the API bridge, image proxy, and HLS manifest/segment proxy. GitHub Pages cannot run Node.js, so the backend is required for catalogue and playback features.

## Deployment
- Pushes to `main` automatically deploy the frontend through `.github/workflows/deploy-pages.yml`.
- Render deploys the backend from `render.yaml` on the free plan.
- Backend health endpoint: `/api/v1/health`.

## Notes
The Render Free service may sleep when idle and take time to wake. Actual playback depends on the upstream provider's availability, permissions, and the user's connection. Use upstream media only where authorised; this project does not bypass DRM, authentication, geo-restrictions, or access controls.


GitHub Pages source is configured to deploy from the GitHub Actions workflow.

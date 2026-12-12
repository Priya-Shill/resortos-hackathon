# ResortOS

ResortOS is a resort guest experience and responsible leisure platform. This repository contains the verified frontend and BFF foundation; product workflows are still placeholders.

## Architecture

- `apps/web-shell`: Ionic React application shell with Capacitor configuration, running on port 5173.
- `apps/mfe-loyalty-wallet`: Loyalty Wallet MFE, port 5174.
- `apps/mfe-shows-dining`: Shows & Dining MFE, port 5175.
- `apps/mfe-play-limits`: Play Limits MFE, port 5176.
- The shell loads all three independently served MFEs through Module Federation.
- `apps/bff`: One Express BFF, running on port 3000. The shell proxies `/api` requests to it.

## Local development

Install the pinned workspace dependencies once:

```sh
npm install
```

Run each command in a separate terminal from the repository root:

```sh
npm run dev:bff
npm run dev:shell
npm run dev:loyalty
npm run dev:shows-dining
npm run dev:play-limits
```

The health endpoint is available at `http://localhost:3000/api/health` and through the shell proxy at `http://localhost:5173/api/health`.

## Current status

The shell, MFE loading, standalone MFE servers, BFF health endpoint, and local Vite proxy are working. The MFE screens are placeholders; loyalty, reservations, play-limit, campaign, and concierge workflows are not implemented.

The native Android project/build, databases, Redis, event streaming, monitoring, and AI features are not implemented yet.

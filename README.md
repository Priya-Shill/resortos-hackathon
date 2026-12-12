# ResortOS

ResortOS is a resort guest experience and responsible leisure platform. This repository is organized as one Ionic React application shell, three independently built micro-frontends, and one Node.js/Express backend-for-frontend (BFF).

## Project folders

- `apps/web-shell`: Ionic React and Capacitor application shell.
- `apps/mfe-loyalty-wallet`: Loyalty Wallet micro-frontend.
- `apps/mfe-shows-dining`: Shows & Dining micro-frontend.
- `apps/mfe-play-limits`: Play Limits micro-frontend.
- `apps/bff`: Single Express backend organized by feature.
- `infra`: Local database, cache, event, and monitoring configuration; Docker Compose supports local development.
- `docs`: Architecture notes, hackathon brief, and technical requirements checklist.
- `evidence`: Screenshots and recordings for the demo and presentation.

The root `package.json` coordinates the five application workspaces. This is an initial project skeleton; dependencies have not been installed and application features have not been implemented.

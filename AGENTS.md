# ResortOS - Project Instructions

## Project

ResortOS is an intelligent resort guest experience
and responsible leisure platform.

## Time constraint

This is an individual hackathon project with only
46 hours available.

## Main rule

KEEP EVERYTHING SIMPLE.

## Development rules

1. Do not over-engineer anything.
2. Do not add unnecessary libraries or technologies.
3. Do not create additional services unless necessary.
4. Follow the approved architecture and technology stack.
5. Build one feature at a time.
6. Write beginner-friendly, understandable code.
7. Avoid unnecessary abstractions and complex patterns.
8. Explain important changes before making them.
9. Never rewrite working components unnecessarily.
10. Do not silently change project requirements.

## AI coding rules

1. Do not build the entire application in one task.
2. First explain the implementation plan.
3. Modify only the files needed for the current task.
4. Run relevant tests after changes.
5. Explain what files were changed and why.
6. Report test failures honestly.
7. Ask before destructive operations.

## Security rules

1. Never commit API keys, passwords or secrets.
2. Never place secrets in frontend code.
3. Do not bypass authentication or authorization.
4. Gaming spending limits must be enforced by
   deterministic backend logic.
5. AI must never override responsible-play limits.
6. Bookings and reward redemptions require
   backend validation and authorization.

## Definition of done

A feature is complete only when:

- It works.
- Relevant tests pass.
- Errors are handled.
- The implementation is understandable.
- Changes have been reviewed.

## Approved Technology Stack

- Frontend: Ionic React, Capacitor, Vite, and Module Federation with Loyalty Wallet, Shows & Dining, and Play Limits MFEs.
- Backend: Node.js and Express, REST APIs, and a BFF architecture.
- Infrastructure: PostgreSQL, MongoDB, Redis, Redpanda, Debezium, Docker Compose, GitHub Actions, CodeQL, npm audit, Prometheus, Grafana, and Alertmanager.

## Product Requirements

- Loyalty and redemption: show current points and tier, let guests redeem points for perks, and provide personalized loyalty earning recommendations.
- Personal spending and time limits: let guests set daily spending or session time limits; automatically lock gaming wallet top-ups when a limit is reached.
- Resort reservations: let guests book dining tables, poolside cabanas, and shows in one place, with digital QR passes.
- Let operators create promotional campaigns for any resort activity or service, not just casino activities, and configure the activity or service, bonus points, campaign duration, guest eligibility, and reward limits.
- Personalize campaign recommendations using guest preferences and campaign eligibility, and provide campaign analytics.
- Award promotional loyalty points only after backend verification that the qualifying activity is complete; prevent duplicate rewards.
- Provide an AI concierge for the resort guest experience.

## AI Concierge and Business Rules

- The AI concierge may assist with guest information, recommendations, and navigation of resort services.
- AI recommendations must respect guest preferences and campaign eligibility. AI must never override responsible-play limits.
- Enforce spending and time limits through deterministic backend logic across resort channels.
- Validate and authorize bookings and reward redemptions in the backend.

## Hackathon Technical Requirements

- Cross-platform web and mobile app using Ionic React and Capacitor.
- Loyalty Wallet, Shows & Dining, and Play Limits MFEs composed through Module Federation.
- BFF architecture with Node.js, Express, and REST APIs.
- Redis caching for live point balances and show seat availability.
- PostgreSQL for reward transactions, bookings, and limit settings.
- MongoDB for guest preferences and resort event logs.
- Redpanda event streaming and Debezium CDC for spending-limit updates and reward redemptions, supporting prompt limit enforcement across channels.
- Automated security scans with GitHub Actions, CodeQL, and npm audit to protect member accounts and wallets.
- Prometheus and Grafana monitoring with Alertmanager alerts if limit-enforcement checks fail or lag.
- Docker Compose for the project infrastructure.
- PPT/diagram-only: show the deployment strategy and integration with the on-premise loyalty and cage-accounting mainframe running legacy Java/SOAP services. These are presentation requirements, not additional application services.

## Submission Requirements

- Submit the presentation, screen-recorded voice walkthrough, live demo, and GitHub link.

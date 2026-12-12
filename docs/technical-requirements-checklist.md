# ResortOS Technical Requirements Evidence Checklist

This checklist maps the 10 hackathon scoring criteria. Application criteria require a working implementation and a test or demo. Criteria 9 and 10 are PPT/diagram-only and do not require application code. Docker Compose supports local development and demonstrations; it is not a separate scoring criterion.

## 1. Cross-platform web and mobile app

- **What must be implemented or presented:** A guest app that works on the web and as a mobile app.
- **Technology/component responsible:** Ionic React, Vite, and Capacitor.
- **Minimum acceptable implementation:** Run the same core guest workflow in the web app and a Capacitor Android build or emulator.
- **Testing/demo method:** Open the app in a desktop browser and demonstrate the same workflow in a Capacitor Android build or emulator. A mobile browser may be supporting evidence but does not replace the mobile app demonstration.
- **Evidence to capture:** Browser and Capacitor Android build/emulator screenshots plus a short recording or live demo. A mobile browser screenshot may be supporting evidence.
- **Status:** Not started.

## 2. Module Federation with three independently built MFEs

- **What must be implemented or presented:** The Ionic React shell loads three independently built MFEs through Module Federation: Loyalty Wallet, Shows & Dining, and Play Limits. Their backend communication goes through the Express BFF.
- **Technology/component responsible:** Ionic React shell, Vite, Module Federation, and the Node.js/Express BFF.
- **Minimum acceptable implementation:** Build and run each named MFE independently, then load all three from the Ionic shell through Module Federation. Each MFE renders a small working feature or screen and uses the Express BFF for backend communication.
- **Testing/demo method:** Start the independent MFE builds, shell, and BFF; navigate to each remote feature in the shell and show its backend request going through the BFF.
- **Evidence to capture:** Screenshots of each MFE in the shell and a short recording showing the independently built MFEs loading through federation and communicating with the backend through the Express BFF.
- **Status:** Not started.

## 3. Backend-for-Frontend and REST APIs

- **What must be implemented or presented:** A backend entry point that serves the guest application through REST APIs and coordinates feature requests.
- **Technology/component responsible:** Node.js and Express BFF.
- **Minimum acceptable implementation:** One Express BFF provides REST endpoints used by the app's demo workflows, with basic input validation and understandable error responses.
- **Testing/demo method:** Exercise representative successful and invalid requests through the app or API client and show the responses.
- **Evidence to capture:** API request/response screenshots or recording, plus a simple client-to-BFF architecture view.
- **Status:** Not started.

## 4. Redis caching

- **What must be implemented or presented:** Cache live loyalty point balances and show seat availability.
- **Technology/component responsible:** Redis, accessed by the BFF.
- **Minimum acceptable implementation:** Cache both values with a clear expiration or refresh approach, handle cache misses, and use the databases as the source of truth.
- **Testing/demo method:** Request a balance or seat availability twice to show the cache read; then show a cache miss being filled from the database.
- **Evidence to capture:** Short demo or cache inspection showing the repeated read and cache-miss path.
- **Status:** Not started.

## 5. Polyglot persistence

- **What must be implemented or presented:** Use relational and document databases for the data assigned to each store.
- **Technology/component responsible:** PostgreSQL for reward transactions, bookings, and guest limit settings; MongoDB for guest preferences and resort event logs; BFF for access and validation.
- **Minimum acceptable implementation:** Save and retrieve representative records from both databases through the BFF. Validate reward redemptions, bookings, and limit changes in the backend.
- **Testing/demo method:** Create/read a reward transaction, booking, and limit setting in PostgreSQL; update/read a guest preference and write/read an event log in MongoDB. Show at least one rejected invalid operation.
- **Evidence to capture:** API responses and database views/queries for representative records in both stores, plus the validation failure.
- **Status:** Not started.

## 6. Event streaming and change data capture

- **What must be implemented or presented:** Stream spending-limit updates and reward redemptions using a real PostgreSQL-to-consumer CDC/event flow to support prompt propagation across channels.
- **Technology/component responsible:** PostgreSQL -> Debezium -> Redpanda -> consumer; Node.js/Express BFF performs deterministic limit and reward validation.
- **Minimum acceptable implementation:** Demonstrate an actual change in PostgreSQL captured by Debezium, published to Redpanda, and received by a consumer. Use a spending-limit update or reward redemption as the event, and show that a reached limit is still enforced by backend logic.
- **Testing/demo method:** Make the source database change and trace that same change through Debezium, Redpanda, and the consumer. Then demonstrate the backend rejecting a top-up after the limit is reached.
- **Evidence to capture:** Recording or screenshots showing the PostgreSQL change, Debezium capture, Redpanda event, consumer receipt, and limit enforcement response.
- **Status:** Not started.

## 7. Code review and automated security scans

- **What must be implemented or presented:** Review code changes and run automated security checks to help protect member accounts and wallets.
- **Technology/component responsible:** GitHub code review, GitHub Actions, CodeQL, and `npm audit`.
- **Minimum acceptable implementation:** Review the submission changes through GitHub and run CodeQL and `npm audit` in GitHub Actions, with scan results available for the submitted revision.
- **Testing/demo method:** Show the reviewed change and completed workflow run, including scan statuses and any findings.
- **Evidence to capture:** GitHub review record and Actions run page with CodeQL and `npm audit` results.
- **Status:** Not started.

## 8. Monitoring and real-time alerts

- **What must be implemented or presented:** Monitor system health and alert when limit-enforcement checks fail or lag.
- **Technology/component responsible:** Prometheus, Grafana, and Alertmanager.
- **Minimum acceptable implementation:** Collect relevant metrics, display them in Grafana, and configure an Alertmanager alert for a limit-check failure or delay.
- **Testing/demo method:** Trigger a controlled failure or delay and show the metric and alert state, then show recovery.
- **Evidence to capture:** Grafana dashboard and Alertmanager alert screenshots or a short recording of the trigger and recovery.
- **Status:** Not started.

## 9. Deployment and scaling strategy - PPT/diagram-only

- **What must be implemented or presented:** Present a deployment and scaling strategy for the proposed ResortOS architecture. This criterion is presentation-only; do not build a deployment platform or scaling service for it.
- **Technology/component responsible:** PPT/architecture diagram using the approved application and infrastructure components. Docker Compose may support the local demo but is not a scoring criterion.
- **Minimum acceptable implementation:** One readable diagram showing where the web/mobile app, BFF, databases, cache, event flow, and monitoring fit, with a concise explanation of how the design could scale. Do not claim unbuilt deployment infrastructure is running.
- **Testing/demo method:** Walk through the diagram in the presentation and explain the deployment boundary and scaling approach.
- **Evidence to capture:** Final deployment and scaling diagram embedded in the presentation.
- **Status:** Not started.

## 10. Legacy system integration - PPT/diagram-only

- **What must be implemented or presented:** Show how ResortOS would integrate with the on-premise resort loyalty and cage-accounting mainframe running legacy Java/SOAP services. This criterion is presentation-only; a live legacy connector is not required.
- **Technology/component responsible:** PPT/architecture diagram only; no additional application service or integration technology is required.
- **Minimum acceptable implementation:** One readable diagram identifies the on-premise mainframe, its legacy Java/SOAP boundary, and the proposed ResortOS connection. Clearly distinguish the proposed connection from implemented features.
- **Testing/demo method:** Walk through the integration path and boundary during the presentation; state that it is a diagram, not a live integration.
- **Evidence to capture:** Final legacy integration diagram embedded in the presentation.
- **Status:** Not started.

## Supporting infrastructure

Docker Compose is supporting infrastructure for starting the local services used by the hackathon implementation and demo. It is not a standalone scoring criterion. Capture its successful startup as supporting demo evidence where useful.

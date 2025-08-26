# test-studio-local-agent


Minimal local agent that supports **only** one operation:


> **Create a browser session** and return `{ sessionId, browser, createdAt }`.


It connects **outbound** to a backend WebSocket hub and listens for a single dispatch type: `session.create`.


## Install & Run (via npx)


```bash
# One-time on a machine (downloads Playwright browsers)
npx playwright install


# Start the local agent and connect to your backend
npx test-studio-local-agent \
--backend-ws ws://<backend-host>:8080/ws/agent \
--agent-id agent-123
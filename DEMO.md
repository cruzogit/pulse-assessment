# Demo video script (3 to 5 minutes)

> A ready-made 3:03 captioned and narrated recording of this exact flow is in `demo/pulse-demo-narrated-v2.mp4` (not committed to git). The long countdowns are fast-forwarded 1.8x and labelled on screen. The script below is for recording your own, with voiceover.

Show the phone (or emulator) screen and, if you can, the backend terminal beside it.

## Before recording

1. Start the backend: `cd backend; npm start` (it shows the server console).
2. Make the app reach it: emulator uses the default `http://10.0.2.2:3000`. On a USB phone run `adb reverse tcp:3000 tcp:3000` and set Server URL to `http://localhost:3000`.
3. For a clean start use a fresh database: restart the backend (in-memory) or use a new phone number.

## Script

| Time | What to do | What to say |
|---|---|---|
| 0:00 | Open the app. Show the login screen. | "Pulse: a caller pays per minute. The server decides all billing; the app only displays it." |
| 0:20 | Tap **Send OTP** for `+910000000001`. Point at the mock-SMS code. Type it, tap **Verify & log in**. | "OTP login with mock SMS. The code is returned in a dev-only field. The phone is locked after sending." |
| 0:50 | Show wallet **₹0**. Try **Call**: it is refused with "Top up your wallet to start a call". | "The seeded caller starts at zero and cannot start a call." |
| 1:10 | Tap **+ ₹2** and show the balance. | "Mock top-up credits the wallet." |
| 1:30 | Tap **Call** on Asha, and tap it twice quickly. | "I double-tapped on purpose: one call, one ₹1 charge. The first minute is debited on connect." |
| 1:50 | On the call screen show the timer, balance ₹1, "Paid time left". Point at the backend console if visible. | "Balance and time come from the server. The app sends a heartbeat every 15 seconds." |
| 2:50 | At 60s the balance drops to ₹0 (minute 2 started). | "A started minute costs ₹1. The server charged minute 2." |
| 3:50 | At about 120s the call ends by itself: "Call ended: balance reached zero", balance ₹0. | "Auto-end at zero: the server ended the call with no extra debit." |
| 4:10 | Run the tests: `cd backend; npm test`. | "Two required tests plus edge cases, run against real Postgres." |

**Hang-up variant:** tap **+ ₹5**, call, wait about 70 seconds, tap **End call**. The summary shows "Charged ₹2" (a 61-second call bills ₹2).

**Tip:** the app has **+ ₹2**, **+ ₹5** and **+ ₹10** buttons. ₹2 makes the auto-end happen at exactly 2 minutes, which keeps the video short.

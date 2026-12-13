# Site Foundry

A website and shop builder for small businesses, charities and public offices.

## Two ways to use it
**File only:** open `index.html`. Build, then press **Export website**. Orders and bookings go to WhatsApp. No online saving or card payments.

**With the server:** accounts, online saving, publishing, order and booking lists, Paystack card payments.

    node server.js          # Node 22.13 or newer, no packages to install

Open http://localhost:3000, press **My account**, create an account, then **Publish**.

## Settings (environment variables)
| Name | Use |
|---|---|
| `PUBLIC_URL` | Your real address, e.g. https://yourdomain.com. Payment returns go here. |
| `PORT`, `HOST`, `DATA_DIR` | Defaults: 3000, 0.0.0.0, ./data |
| `PLATFORM_PAYSTACK_KEY`, `PLAN_PRICE` | Set both to charge owners (naira per 30 days) before they can publish. |

Each owner pastes their own Paystack secret key, so buyers' money goes to the owner.
The Paystack webhook address is `PUBLIC_URL/api/webhooks/paystack`.

## Before real customers
- Use a VPS or Node hosting with HTTPS in front. Never send PINs over plain http.
- Back up the whole `data` folder. Losing `data/secret` makes saved payment keys unreadable.
- Phone numbers are not verified by SMS and there is no PIN reset. Add an SMS provider first.
- Attempt limits count the connecting address, so behind a proxy all visitors share one limit. Adjust `server.js` for your proxy.
- Pictures and videos are stored inside the database. Move them to file storage before you have many users.
- Test one real payment with test keys, then one small live payment.
- Test Safari and real phones.

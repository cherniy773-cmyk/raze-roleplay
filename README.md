# RAZE RolePlay website

Requires Node.js 22.13 or newer. No packages to install.

```
cp .env.example .env    # then edit it
npm start               # http://localhost:3000
npm test                # end-to-end checks
```

## Go live
- Use a host that runs a Node process (a VPS, Render, Railway...). Static hosting will not work.
- The host must allow outgoing UDP to your game server, or the status will show Offline.
- Keep the `data/` folder on persistent disk: accounts and news live in `data/raze.db`.
- Put HTTPS in front, set `SITE_URL=https://your-domain` and `TRUST_PROXY=1`.

## Admin
Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (12+ characters) in `.env`, restart, log in,
then open **Administration** to publish or delete announcements.

## Updating content
- Gangs, factions, staff, leaderboard: edit `data/build-community.js`, run `node data/build-community.js`,
  and restart. Or set `DATA_URL` to a JSON feed from your game database.
- Rules: `data/rules.js`
- Background: replace `public/img/hero.svg`

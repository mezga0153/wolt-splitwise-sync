# 🤖 Automated Scheduling

## Option 1: PM2 (Recommended) 🚀

PM2 is a process manager for Node.js - super simple and handles everything for you!

### Setup Steps:

1. **Install PM2 globally:**
   ```bash
   npm install -g pm2
   ```

2. **Configure PM2 to start on boot (run once):**
   ```bash
   pm2 startup
   ```
   Follow the instructions PM2 gives you - it will provide a command to run with `sudo`.

3. **Start the scheduler:**
   ```bash
   pm2 start ecosystem.config.json
   ```

4. **Save PM2 process list:**
   ```bash
   pm2 save
   ```
   This ensures your sync process restarts automatically after reboots.

5. **Done!** 🎉 See the schedule below.

### The Schedule

`ecosystem.config.json` defines **two** PM2 apps that run the same `split.js`. Their
scheduled hours never overlap. `pm2 start` does launch both at the same moment, though, so
`split.js` holds a lock (`.sync.lock`) and a second sync that finds it skips its run:

| App | Cron | When it runs |
|-----|------|--------------|
| `wolt-sync-hourly` | `0 10,11,14,15,...,23 * * *` | Hourly at :00, from 10:00 to 23:00 |
| `wolt-sync-lunch`  | `0,15,30,45 12,13 * * *` | Every 15 min, 12:00 to 13:45 |

Together they cover every 15 minutes across the 12:00–14:00 lunch window (14:00 is
the hourly app's slot). **Nothing runs between 00:00 and 09:59.** That's 20 runs a day.

⚠️ The hourly app enumerates its hours instead of writing `10,11,14-23` because PM2's
cron parser (croner) rejects a range and a comma list in the same field —
`Range with stepping cannot coexist with ,`. PM2 fails **silently** on this: it
prints `[PM2] cron restart at <pattern>` and exits 1 with no error, starting nothing.
If `pm2 start` seems to do nothing, check your cron pattern first.

Both apps use `autorestart: false` — `split.js` is a one-shot script that exits when
it's done, so PM2 must NOT restart it on exit. It sits in `stopped` status between
runs; that is normal and expected. If you ever see it restarting in a tight loop,
it was started ad-hoc (`pm2 start split.js`) instead of from the ecosystem file,
which turns `autorestart` back on.

### Managing with PM2:

**View status:**
```bash
pm2 list
```

**View logs (live, both apps share the same log files):**
```bash
pm2 logs
```

**Stop / start / restart everything:**
```bash
pm2 stop  wolt-sync-hourly wolt-sync-lunch
pm2 start wolt-sync-hourly wolt-sync-lunch
pm2 restart wolt-sync-hourly wolt-sync-lunch
```

**Run it now (without waiting):**
```bash
npm start
# or
node split.js
```

**Remove from PM2:**
```bash
pm2 delete wolt-sync-hourly wolt-sync-lunch
```

**Update the schedule:**
Edit the `cron_restart` lines in `ecosystem.config.json`, then re-register:
```bash
pm2 delete wolt-sync-hourly wolt-sync-lunch
pm2 start ecosystem.config.json
pm2 save
```
Note that `pm2 start ecosystem.config.json` runs every app once immediately. Start
them one at a time (`--only <name>`) if you want to avoid two concurrent syncs
racing on `processed_orders.json`.

### Cron Schedule Examples:

```json
"cron_restart": "0 * * * *"      // Every hour at :00
"cron_restart": "30 * * * *"     // Every hour at :30
"cron_restart": "0 */2 * * *"    // Every 2 hours
"cron_restart": "0 10-23 * * *"  // Hourly, but not between midnight and 10am
"cron_restart": "0 12 * * 1-5"   // Weekdays at 12:00
```

---

## Option 2: cron (Classic) 🕰️

If you prefer the old-school way:

1. **Edit your crontab:**
   ```bash
   crontab -e
   ```

2. **Add this line (replace `/path/to/project` with your actual path):**
   ```
   0 * * * * cd /path/to/project && /usr/local/bin/node split.js >> /path/to/project/logs/cron.log 2>&1
   ```
   This runs at the top of every hour (12:00, 13:00, 14:00, etc.)

3. **For every hour at :30 past the hour:**
   ```
   30 * * * * cd /path/to/project && /usr/local/bin/node split.js >> /path/to/project/logs/cron.log 2>&1
   ```

**Note:** macOS requires you to give Terminal (or iTerm) "Full Disk Access" in System Preferences → Security & Privacy for cron to work properly.

---

## Option 3: Shortcuts App (GUI) 🖱️

For the non-terminal folks:

1. Open **Shortcuts** app
2. Create new Shortcut
3. Add action: **Run Shell Script**
4. Paste (replace `/path/to/project` with your actual path):
   ```bash
   cd /path/to/project && /usr/local/bin/node split.js
   ```
5. Save as "Wolt Sync"
6. Go to Shortcuts Settings → Automation
7. Add new automation → Time of Day
8. Set to repeat every 1 hour
9. Choose your "Wolt Sync" shortcut

---

## Troubleshooting 🔧

**PM2 not starting on reboot**
- Run `pm2 startup` and follow the instructions
- Then run `pm2 save` to save the current process list

**"node: command not found" with cron**
- Use the full path to node: `which node` to find it
- Update your crontab with the full path

**"Operation not permitted" with cron**
- Give Terminal/iTerm "Full Disk Access" in System Preferences → Security & Privacy

**Nothing happens**
- Check PM2 logs: `pm2 logs`
- Make sure Chrome profile exists: `npm run wolt:login`

**Authentication expires**
- The app will automatically email you when the Wolt session expires
- Just run `npm run wolt:login` to re-authenticate
- Email notifications include helpful solutions for common errors

---

**Recommended:** Use PM2 (Option 1) - it's the simplest and most reliable! 🎯

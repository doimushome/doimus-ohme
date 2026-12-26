# doimus-ohme

Doimus plugin for **Ohme** EV chargers via the Ohme cloud API — charging control, max charge, target charge level and live status.

## Setup

1. Install the plugin in Doimus and open its settings.
2. Enter the **email and password** of your Ohme account (regular email sign-in — Google/Apple sign-in is not supported). The password is stored encrypted on your hub and used only to sign in to Ohme's cloud.
3. Save and run the connection test. The charger appears as an **EV Charger** (`car_charger`) device.

Ohme is cloud-only: this plugin talks to Ohme's API over the internet (there is no local API on Ohme chargers). It uses the same public Ohme/Firebase client key as the Ohme apps and the community `ohmepy` library so you only need your Ohme email and password.

## Config

| Field | Required | Description |
|---|---|---|
| Ohme account email | yes | Email address of your Ohme account. |
| Ohme account password | yes | Stored encrypted on your hub; used only to sign in to Ohme's cloud. |
| Poll interval (seconds) | no | Advanced. Default 30, range 10–300. |

## Devices

One `car_charger` device per Ohme charger:

| Capability / state | Description |
|---|---|
| `on` (toggle) | Charging enabled: on resumes a paused session, off pauses the active session. |
| `max_charge` (toggle) | **Max charge** mode (instant charge) versus Smart charge. |
| `target_soc` (stepper) | Target charge level 0–100% for the next/current charge rule (persisted when Ohme allows editable rules). |
| `charge_status` | Raw Ohme status: `unplugged`, `plugged_in`, `pending_approval`, `charging`, `paused`, `finished`. |
| `connector_status` | Mapped status: `idle` (unplugged/finished), `waiting_for_ev` (plugged in / pending approval), `charging`, `paused`, `offline`, `unknown`. |
| `charging` / `outlet_in_use` | State flags. |
| `power` / `current` / `voltage` | Live charge power (W), current (A) and voltage (V) from the active charge session. |
| `battery_soc` | Vehicle battery percentage when reported by Ohme. |
| `target_soc_min` / `target_soc_max` | 0 / 100% stepper bounds. |
| `firmware_version` | Charger firmware version label from the Ohme account. |

## Notes and limitations

- **Cloud account required:** Ohme chargers have no local API; this plugin requires internet access and your Ohme account credentials. The password is stored encrypted by the hub and never logged.
- **Sign-in:** Ohme authentication uses Firebase email/password sign-in with Ohme's public Firebase web client key (a client identifier embedded in the Ohme apps, not a user credential). Sessions refresh automatically after about 45 minutes.
- **Target charge rule:** changing `target_soc` updates the active/next charge rule with the same persist/recalculate logic as the official apps and `ohmepy`; routine-defined rules are applied for this session without overwriting the routine. Setting the level does not change charging mode.
- **Not all Ohme features are exposed yet** — solar boost, price cap, preconditioning time, vehicle selection and RFID approvals are not part of 0.1.0.
- **Not affiliated with Ohme.** This is an independent Doimus plugin.

## References

Protocol references consulted (independent implementation, no upstream code included):

- [Home Assistant Ohme integration](https://github.com/home-assistant/core/tree/dev/homeassistant/components/ohme) — [docs](https://www.home-assistant.io/integrations/ohme/)
- [ohmepy](https://github.com/dan-r/ohmepy)

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). Protocol references are credited in [NOTICE](./NOTICE).

# Seed locations

`locations.json` is the replaceable source of truth for buildings, laundry
rooms, and machines. The server seeds an empty database from it on first start.
`npm run seed:validate` checks it against the zod schema in
`packages/shared/src/seed.ts`; `npm run seed:reset` wipes the location tables
(and machine-scoped observations/reports/watches) and reloads this file.

The shipped data is the user's real building: **400 Broome Street** (NYU
residence), one laundry room (`400-broome-laundry`, basement level `B1`) with
front-load Maytag/Hercules washers and dryers.

- Confirmed visible machine numbers: **26, 27, 28** (front-load washers and
  dryers; washer cycle ~60 min, dryer cycle 54 min for $1.00).
- **Estimate / comment (JSON cannot hold comments):** machine numbers 29–31
  on each bank (and the opposite-style duplicate numbers) are reasonable
  placeholders added so the room renders a full grid; replace them once the
  live capture confirms the actual machine list.
- `cycle_minutes` is 60 for washers and 54 for dryers, from the posted charges.
- All `external_id` values are intentionally blank (`null`) with an implicit
  `// TODO(discovery)` marker: fill them from the live capture later, once the
  vendor machine ids are known. The server's Hercules source skips unmapped
  machines until then.

## Shape

The file is strict JSON: unknown fields, duplicate ids/labels/grid positions,
and duplicate `external_id`s are rejected with a path to the problem.

| Field | Type | Notes |
| --- | --- | --- |
| `schema_version` | `1` | Must be the literal number `1`. |
| `buildings[].id` | string | Lowercase letters, digits, `-`, `_`; globally unique. |
| `buildings[].name` | string | Display name. |
| `buildings[].rooms[]` | array | At least one room per building. |
| `rooms[].id` | string | Globally unique. |
| `rooms[].name` | string | e.g. "Garden Level Laundry". |
| `rooms[].floor` | string | e.g. "B1", "3". |
| `rooms[].machines[]` | array | At least one machine per room. |
| `machines[].id` | string | Our internal, globally unique id. |
| `machines[].type` | `"washer"` or `"dryer"` | |
| `machines[].label` | string | Short label shown on the card, e.g. "W3"; unique within the room. |
| `machines[].cycle_minutes` | integer | 10–180; used for estimates and the "I just started this" countdown. |
| `machines[].external_id` | string or `null` | Maps this machine to the vendor's machine id. Required (non-null) before enabling `hercules`. |
| `machines[].position_x` | integer | 0-based column in the simple room-layout grid. |
| `machines[].position_y` | integer | 0-based row; must be unique per room together with `position_x`. |

## Example

```json
{
  "schema_version": 1,
  "buildings": [
    {
      "id": "example-hall",
      "name": "Example Hall",
      "rooms": [
        {
          "id": "example-hall-b1",
          "name": "Basement Laundry",
          "floor": "B1",
          "machines": [
            {
              "id": "example-hall-b1-w1",
              "type": "washer",
              "label": "W1",
              "cycle_minutes": 35,
              "external_id": "vendor-machine-101",
              "position_x": 0,
              "position_y": 0
            },
            {
              "id": "example-hall-b1-d1",
              "type": "dryer",
              "label": "D1",
              "cycle_minutes": 50,
              "external_id": null,
              "position_x": 0,
              "position_y": 4
            }
          ]
        }
      ]
    }
  ]
}
```

## Mapping to the vendor

Every `external_id` must be unique. When the vendor's machine ids are known
(from the discovery toolkit or the vendor), fill `external_id` for each machine
that exists in the vendor app. Leave `null` for machines the vendor does not
expose; the Hercules source will simply skip those. See `HANDOFF.md` for the
takeover checklist.

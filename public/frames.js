// The illustrated frames a host can put around every message in the reel. Same list as stitcher/frames/frames.json.
// Every frame follows the Churpie card standard: one video window and one name plate, in reel pixels (720x1280).
export const STANDARD = {"note": "Every frame shares one window and one name plate (the Churpie card standard, 1080x1920 = 720x1280 here at 2/3).", "window": [52, 172, 616, 936], "plate": [37, 140, 293, 73]}
export const FRAMES = [
 {
  "id": "airmail",
  "label": "Airmail",
  "collection": "Everyday",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "christmas-window",
  "label": "Christmas window",
  "collection": "Holidays",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "nutcracker",
  "label": "Toy theater",
  "collection": "Holidays",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#7A1F1F"
 },
 {
  "id": "alice-holiday",
  "label": "Looking-glass with holly",
  "collection": "Holidays",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "alice-everyday",
  "label": "Looking-glass",
  "collection": "Storybook",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "pride",
  "label": "Regency portrait",
  "collection": "Storybook",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "odyssey",
  "label": "Greek vase",
  "collection": "Storybook",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "oz",
  "label": "Emerald gate",
  "collection": "Storybook",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#1F4A2E"
 },
 {
  "id": "wuthering",
  "label": "Moorland window",
  "collection": "Storybook",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "whitenights",
  "label": "Canal bridge",
  "collection": "Storybook",
  "quiet": false,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#3A2A1E"
 },
 {
  "id": "memorial",
  "label": "Pressed flowers",
  "collection": "Quiet",
  "quiet": true,
  "window": [
   52,
   172,
   616,
   936
  ],
  "tag": [
   37,
   140,
   293,
   73
  ],
  "ink": "#5A4A44"
 }
]
export const FRAME_IDS = FRAMES.map((f) => f.id)
export const frameById = (id) => FRAMES.find((f) => f.id === id) || null

// Sculpts parts of the player's body off the main thread. Message: index into PARTS; reply: { part, material, mesh }.
import { PARTS } from './body.js';

self.onmessage = ({ data: part }) => {
  const [material, build] = PARTS[part], mesh = build();
  self.postMessage({ part, material, mesh }, Object.values(mesh).map((a) => a.buffer));
};

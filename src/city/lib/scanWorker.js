// Works out surface materials off the main thread. Message: { name, size }; reply: { name, diff, nor, arm }.
import { makeScan } from './scans.js';

self.onmessage = ({ data: { name, size } }) => {
  const out = makeScan(name, size);
  self.postMessage({ name, ...out }, [out.diff.buffer, out.nor.buffer, out.arm.buffer]);
};

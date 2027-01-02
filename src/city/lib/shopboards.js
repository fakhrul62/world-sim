// Painted signboards for shops the map knows nothing about: invented names in Bangla and English on one atlas.
import { canvasTexture } from './textures.js';

const FONT = '"Noto Sans Bengali", "Nirmala UI", "Hind Siliguri", "Segoe UI", Arial, sans-serif';
export const COLS = 2, ROWS = 12;
// [Bangla name, English line, ground, lettering, accent]
const BOARDS = [
  ['মায়ের দোয়া স্টোর', 'MAYER DOA STORE', '#c4161c', '#fff3b0', '#ffd400'], ['ভাই ভাই ইলেকট্রনিক্স', 'VAI VAI ELECTRONICS', '#0b3f94', '#ffffff', '#ffd400'],
  ['নিউ ঢাকা ফার্মেসি', 'NEW DHAKA PHARMACY', '#f4f4ec', '#0a7a3c', '#d11a1a'], ['বিসমিল্লাহ হোটেল এন্ড রেস্টুরেন্ট', 'BISMILLAH RESTAURANT', '#ffd21a', '#b3120c', '#0d6b34'],
  ['আল-আমিন টেইলার্স', 'AL-AMIN TAILORS & FABRICS', '#4b1260', '#ffffff', '#ff9ad1'], ['রূপসী বিউটি পার্লার', 'RUPOSHI BEAUTY PARLOUR', '#d81b70', '#ffffff', '#ffe27a'],
  ['জনতা হার্ডওয়্যার', 'JANATA HARDWARE & SANITARY', '#e8e6dc', '#12306e', '#e0421b'], ['সততা মোবাইল সার্ভিসিং', 'SATATA MOBILE SERVICING', '#0c0c10', '#36e06c', '#ffffff'],
  ['মধুবন মিষ্টান্ন ভাণ্ডার', 'MODHUBON SWEETS', '#7a1020', '#ffe08a', '#ffe08a'], ['স্টুডেন্ট লাইব্রেরি', 'STUDENT LIBRARY · PHOTOCOPY', '#f7f2dc', '#1b2f6b', '#c4161c'],
  ['একতা চাউল ভাণ্ডার', 'EKATA RICE STORE', '#0d6b34', '#ffffff', '#ffd400'], ['সোনালী জুয়েলার্স', 'SHONALI JEWELLERS', '#2a0d0d', '#f3c552', '#f3c552'],
  ['ফ্রেশ বেকারি', 'FRESH BAKERY & FAST FOOD', '#f07d12', '#ffffff', '#6b1d0f'], ['শাপলা স্টুডিও', 'SHAPLA DIGITAL STUDIO', '#0a7f8c', '#ffffff', '#ffec3d'],
  ['বন্ধু টি স্টল', 'BONDHU TEA STALL', '#1d5c2c', '#fff7c2', '#e2231a'], ['মদিনা সুপার শপ', 'MADINA SUPER SHOP', '#ffffff', '#c4161c', '#0d6b34'],
  ['নিরাময় ডায়াগনস্টিক', 'NIRAMOY DIAGNOSTIC', '#eef4f8', '#0b4ea2', '#d11a1a'], ['রহমান অটো পার্টস', 'RAHMAN AUTO PARTS', '#1c2733', '#ffcf2e', '#e2231a'],
  ['ঘরোয়া কিচেন', 'GHOROA KITCHEN', '#9b1b12', '#ffffff', '#ffc527'], ['নকশী বুটিকস', 'NOKSHI BOUTIQUES', '#f3e3c3', '#7d0f2c', '#1d6a5b'],
  ['ইসলাম লন্ড্রি', 'ISLAM LAUNDRY', '#2a78c8', '#ffffff', '#ffffff'], ['তাজা ফলের দোকান', 'FRESH FRUITS', '#2f8f2f', '#fff38a', '#ff7a1a'],
  ['ক্রিয়েটিভ কম্পিউটার', 'CREATIVE COMPUTER & TRAINING', '#14265c', '#ffffff', '#34c6ff'], ['ঢাকা সাইকেল মার্ট', 'DHAKA CYCLE MART', '#d9d4c4', '#a01212', '#14265c'],
];

/** Texture of COLS x ROWS boards, sun-bleached and rain-streaked. */
export function boardAtlas(big) {
  const size = big ? 2048 : 1024, w = 1024 / COLS, h = 1024 / ROWS;
  return canvasTexture(size, (g) => {
    g.scale(size / 1024, size / 1024);
    BOARDS.forEach(([bn, en, ground, ink, accent], i) => {
      const x = (i % COLS) * w, y = Math.floor(i / COLS) * h, kind = i % 4, R = (k) => { const s = Math.sin(i * 91.7 + k * 47.3) * 43758.5; return s - Math.floor(s); };
      g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip();
      g.fillStyle = ground; g.fillRect(x, y, w, h);
      if (kind === 0) { g.fillStyle = accent; g.fillRect(x, y + h * 0.9, w, h * 0.1); }
      if (kind === 1) { g.strokeStyle = accent; g.lineWidth = 4; g.strokeRect(x + 5, y + 5, w - 10, h - 10); }
      if (kind === 2) { g.fillStyle = accent; g.beginPath(); g.moveTo(x, y); g.lineTo(x + 74, y); g.lineTo(x + 44, y + h); g.lineTo(x, y + h); g.fill(); }
      if (kind === 3) { g.fillStyle = accent; g.beginPath(); g.arc(x + w - 40, y + h / 2, 27, 0, 7); g.fill(); g.fillStyle = ground; g.beginPath(); g.arc(x + w - 40, y + h / 2, 15, 0, 7); g.fill(); }
      const left = x + (kind === 2 ? 80 : 16), room = w - (kind === 2 ? 92 : kind === 3 ? 90 : 32), mid = left + room / 2;
      g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = ink;
      g.font = `800 42px ${FONT}`; g.fillText(bn, mid, y + h * 0.4, room);
      g.font = `700 17px ${FONT}`; g.fillText(en, mid, y + h * 0.76, room);
      // years of sun, rain and dust
      for (let k = 0; k < 26; k++) { g.fillStyle = `rgba(60,48,34,${0.03 + R(k) * 0.1})`; g.fillRect(x + R(k + 40) * w, y, 1 + R(k + 80) * 4, h * (0.3 + R(k + 120) * 0.7)); }
      const fade = g.createLinearGradient(x, y, x + w * 0.4, y + h); fade.addColorStop(0, 'rgba(235,228,210,0.2)'); fade.addColorStop(1, 'rgba(90,80,60,0.12)');
      g.fillStyle = fade; g.fillRect(x, y, w, h);
      g.restore();
    });
  }, { repeat: false });
}

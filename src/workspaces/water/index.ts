/** Water · Sail & Boat workspace (placeholder until built). */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';

export const water: Workspace = {
  id: 'water',
  name: 'Water · Sail & Boat',
  short: 'Water',
  color: '#38BDF8',
  icon: ICONS.water,
  question: 'When should I leave, and what will it be like out there when I get there?',
  mount(ctx) {
    fill(ctx.panel.answer, h('div', { class: 'headline' }, 'Coming soon'));
  },
};

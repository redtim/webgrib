/** Trail · Hike, Ride, Camp workspace (placeholder until built). */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';

export const trail: Workspace = {
  id: 'trail',
  name: 'Trail · Hike, Ride, Camp',
  short: 'Trail',
  color: '#A3E635',
  icon: ICONS.trail,
  question: 'Will my route be dry, safe and pleasant for the hours I am on it?',
  mount(ctx) {
    fill(ctx.panel.answer, h('div', { class: 'headline' }, 'Coming soon'));
  },
};

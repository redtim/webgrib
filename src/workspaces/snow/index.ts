/** Snow · Ski & Ride workspace (placeholder until built). */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';

export const snow: Workspace = {
  id: 'snow',
  name: 'Snow · Ski & Ride',
  short: 'Snow',
  color: '#A5B4FC',
  icon: ICONS.snow,
  question: 'Where and when is the good snow, and can I get there safely?',
  mount(ctx) {
    fill(ctx.panel.answer, h('div', { class: 'headline' }, 'Coming soon'));
  },
};

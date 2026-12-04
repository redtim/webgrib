/** Lab · Forecast Workbench workspace (placeholder until built). */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';

export const lab: Workspace = {
  id: 'lab',
  name: 'Lab · Forecast Workbench',
  short: 'Lab',
  color: '#F472B6',
  icon: ICONS.lab,
  question: 'Let me see the raw guidance, compare it, and make my own call.',
  mount(ctx) {
    fill(ctx.panel.answer, h('div', { class: 'headline' }, 'Coming soon'));
  },
};

/** Wind & Wave · Sessions workspace (placeholder until built). */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';

export const wind: Workspace = {
  id: 'wind',
  name: 'Wind & Wave · Sessions',
  short: 'Wind & Wave',
  color: '#2DD4BF',
  icon: ICONS.wind,
  question: 'Is it on at my spot, when, and is it worth the drive?',
  mount(ctx) {
    fill(ctx.panel.answer, h('div', { class: 'headline' }, 'Coming soon'));
  },
};

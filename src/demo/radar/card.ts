/** Easy mode's radar controls, in the card at the top left: site, product, colour scale. */

import { drawScale } from '../../radar/legend.js';
import { RANGE_FOLDED_COLOR, type ProductId } from '../../radar/colors.js';
import type { RadarController, RadarSnapshot } from '../../radar/controller.js';
import { onUnitChange, unitLabel } from '../units.js';
import { legendEnds } from './rules.js';

const PRODUCT_NAMES: [ProductId, string][] = [['REF', 'Precipitation'], ['VEL', 'Velocity']];

export class RadarCard {
  private readonly site = document.createElement('select');
  private readonly buttons = new Map<ProductId, HTMLButtonElement>();
  private readonly scale = document.createElement('canvas');
  private readonly ends = document.createElement('div');
  private readonly folded = document.createElement('div');
  /** What the controls were last drawn from, so playback does not redraw them. */
  private drawnSites = '';
  private drawnProduct: ProductId | '' = '';

  constructor(private readonly root: HTMLElement, controller: RadarController) {
    this.site.setAttribute('aria-label', 'Radar site');
    this.site.addEventListener('change', () => controller.setSite(this.site.value));

    const products = document.createElement('div');
    products.className = 'radar-products';
    for (const [id, name] of PRODUCT_NAMES) {
      const button = document.createElement('button');
      button.textContent = name;
      button.addEventListener('click', () => controller.setProduct(id));
      this.buttons.set(id, button);
      products.appendChild(button);
    }

    this.scale.className = 'radar-scale';
    this.scale.width = 212;
    this.scale.height = 10;
    this.ends.className = 'radar-ends';
    this.folded.className = 'radar-folded';
    const swatch = document.createElement('i');
    swatch.style.background = `rgb(${RANGE_FOLDED_COLOR})`;
    this.folded.append(swatch, 'range folded');
    root.append(this.site, products, this.scale, this.ends, this.folded);

    onUnitChange(() => {
      if (this.drawnProduct) this.drawLegend(this.drawnProduct);
    });
  }

  render({ view, sites }: RadarSnapshot): void {
    this.root.hidden = false;
    const siteList = `${view.site} ${sites.join()}`;
    if (siteList !== this.drawnSites) {
      this.drawnSites = siteList;
      this.site.replaceChildren(...sites.map((id) => new Option(id, id, false, id === view.site)));
      this.site.value = view.site;
    }
    if (view.product !== this.drawnProduct) {
      this.drawnProduct = view.product;
      for (const [id, button] of this.buttons) button.setAttribute('aria-pressed', String(id === view.product));
      this.drawLegend(view.product);
    }
  }

  hide(): void {
    this.root.hidden = true;
  }

  private drawLegend(product: ProductId): void {
    drawScale(this.scale, product);
    const { low, mid, high } = legendEnds(product, unitLabel('speed'));
    this.ends.replaceChildren(...[low, mid, high].map((text) => {
      const span = document.createElement('span');
      span.textContent = text;
      return span;
    }));
    this.folded.hidden = product !== 'VEL';
  }
}

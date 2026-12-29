/*
  Cart auto-add
  Adds a product to the cart once the cart subtotal reaches a threshold, and removes it
  again if the subtotal drops back below. Configured in snippets/cart-drawer.liquid via
  window.cartAutoAdd = { variantId, threshold }.

  Optional config:
  - discountCode: code that makes the item free. It is applied together with the item, and
    Shopify has the last word: if the code does not make the item free, or it knocks out a
    code the customer already had, the item is taken out again. Nobody pays for the gift.
  - oneTimeOnly: subscription lines don't count toward the threshold.
  - startsAt / endsAt: only add between these times (ms since epoch).

  The auto-added line carries a hidden `_auto_added` property so it can be told apart
  from the same product added by the customer, and so it never counts toward the threshold.
  If the customer removes the auto-added item while above the threshold, it is not re-added
  until the subtotal drops below the threshold and crosses it again.

  With `enabled: false` nothing is added, and previously auto-added lines are removed.
*/
(() => {
  const config = window.cartAutoAdd;
  if (!config || !config.variantId || !config.threshold) return;

  const PROPERTY_KEY = '_auto_added';
  const STATE_KEY = `cart-auto-add:${config.variantId}`;
  const CART_ENDPOINT_PATTERN = /\/cart\/(add|change|update|clear)(\.js)?(\?|$)/;

  let running = false;
  let rerun = false;
  let timer;

  const getState = () => {
    try {
      return sessionStorage.getItem(STATE_KEY);
    } catch (e) {
      return null;
    }
  };

  const setState = (value) => {
    try {
      if (value) {
        sessionStorage.setItem(STATE_KEY, value);
      } else {
        sessionStorage.removeItem(STATE_KEY);
      }
    } catch (e) {}
  };

  const isAutoAddedLine = (item) =>
    item.variant_id === config.variantId && item.properties && item.properties[PROPERTY_KEY];

  const isLive = () => {
    const now = Date.now();
    return config.enabled !== false && !(now < config.startsAt) && !(now >= config.endsAt);
  };

  const fetchCart = () => originalFetch(`${window.routes.cart_url}.js`).then((response) => response.json());

  const sameCode = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const getCodes = (cart) => (cart.discount_codes || []).map((discount) => discount.code);
  const hasCode = (cart) => getCodes(cart).some((code) => sameCode(code, config.discountCode));
  const setCodes = (codes) => jsonRequest(`${window.routes.cart_update_url}.js`, { discount: codes.join(',') });

  // The code may land on the customer's own line of the same product; either way one is free.
  const isFree = (cart) =>
    !config.discountCode ||
    cart.items.some(
      (item) =>
        item.variant_id === config.variantId &&
        (item.line_level_discount_allocations || []).some(
          (allocation) => allocation.amount > 0 && sameCode(allocation.discount_application.title, config.discountCode)
        )
    );

  const lostCode = (before, after) =>
    (before.discount_codes || [])
      .filter((discount) => discount.applicable && !sameCode(discount.code, config.discountCode))
      .some(
        (discount) => !(after.discount_codes || []).some((d) => sameCode(d.code, discount.code) && d.applicable)
      );

  const getQualifyingSubtotal = (cart) =>
    cart.items
      .filter((item) => !isAutoAddedLine(item) && !(config.oneTimeOnly && item.selling_plan_allocation))
      .reduce((sum, item) => sum + item.final_line_price, 0);

  // Remembers which cart the code was refused for, so the same cart isn't retried on every page.
  const refusedState = (cart) =>
    `refused:${cart.items
      .filter((item) => !isAutoAddedLine(item))
      .map((item) => `${item.variant_id}x${item.quantity}`)
      .join()}|${getCodes(cart)
      .filter((code) => !sameCode(code, config.discountCode))
      .join()}`;

  // A partly discounted line is listed twice with the same key, so work by unique key.
  const getAutoKeys = (cart) => [...new Set(cart.items.filter(isAutoAddedLine).map((item) => item.key))];

  const removeAutoLines = async (cart) => {
    for (const id of getAutoKeys(cart)) {
      await jsonRequest(`${window.routes.cart_change_url}.js`, { id, quantity: 0 });
    }
    if (config.discountCode && hasCode(cart)) {
      await setCodes(getCodes(cart).filter((code) => !sameCode(code, config.discountCode)));
    }
  };

  // While lines are being added or removed, line numbers shift: block the cart controls.
  const lockCart = () => {
    const items = document.getElementById('CartDrawer-CartItems') || document.getElementById('main-cart-items');
    const buttons = [...document.querySelectorAll('#CartDrawer-Checkout, #checkout')].filter((b) => !b.disabled);
    if (items) items.classList.add('cart__items--disabled');
    buttons.forEach((button) => (button.disabled = true));
    return () => {
      if (items) items.classList.remove('cart__items--disabled');
      buttons.forEach((button) => (button.disabled = false));
    };
  };

  // Threshold is in shop currency cents; convert when the customer shops in another currency.
  const getThreshold = () => {
    const rate = parseFloat(window.Shopify && window.Shopify.currency && window.Shopify.currency.rate);
    return config.threshold * (rate > 0 ? rate : 1);
  };

  const jsonRequest = (url, body) =>
    originalFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    }).then((response) => {
      if (!response.ok) throw new Error(`${url} responded ${response.status}`);
      return response.json();
    });

  const refreshCartUI = () => {
    if (document.getElementById('main-cart-items')) {
      window.location.reload();
      return Promise.resolve();
    }

    return originalFetch(`${window.routes.cart_url}?sections=cart-drawer,cart-icon-bubble`)
      .then((response) => response.json())
      .then((sections) => {
        const cartDrawer = document.querySelector('cart-drawer');
        const drawerHtml = new DOMParser().parseFromString(sections['cart-drawer'], 'text/html');
        const target = document.getElementById('CartDrawer');
        const source = drawerHtml.getElementById('CartDrawer');
        if (cartDrawer && target && source) {
          target.innerHTML = source.innerHTML;
          cartDrawer.classList.toggle('is-empty', !source.querySelector('.cart-item'));
          const overlay = cartDrawer.querySelector('#CartDrawer-Overlay');
          if (overlay) overlay.addEventListener('click', cartDrawer.close.bind(cartDrawer));
          const inner = target.querySelector('.drawer__inner');
          if (inner && cartDrawer.classList.contains('active') && typeof trapFocus === 'function') {
            trapFocus(target, inner);
          }
        }

        const bubble = document.getElementById('cart-icon-bubble');
        const bubbleHtml = new DOMParser().parseFromString(sections['cart-icon-bubble'], 'text/html');
        const bubbleSource = bubbleHtml.querySelector('.shopify-section');
        if (bubble && bubbleSource) bubble.innerHTML = bubbleSource.innerHTML;
      });
  };

  const sync = async () => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;

    let unlock = () => {};

    try {
      const cart = await fetchCart();
      const autoLines = cart.items.filter(isAutoAddedLine);
      const autoQuantity = autoLines.reduce((sum, item) => sum + item.quantity, 0);
      const qualifies = isLive() && getQualifyingSubtotal(cart) >= getThreshold();
      const state = getState();
      let changed = false;

      if (qualifies && autoQuantity === 0) {
        if (state === 'added') {
          // Customer removed the auto-added item themselves; respect that.
          setState('declined');
          if (config.discountCode && hasCode(cart) && !isFree(cart)) {
            await setCodes(getCodes(cart).filter((code) => !sameCode(code, config.discountCode)));
          }
        } else if (state !== 'declined' && state !== refusedState(cart)) {
          unlock = lockCart();
          if (config.discountCode && !hasCode(cart)) await setCodes([...getCodes(cart), config.discountCode]);
          await jsonRequest(`${window.routes.cart_add_url}.js`, {
            items: [{ id: config.variantId, quantity: 1, properties: { [PROPERTY_KEY]: 'true' } }],
          });
          const updated = config.discountCode ? await fetchCart() : cart;
          if (isFree(updated) && !lostCode(cart, updated)) {
            setState('added');
            changed = true;
          } else {
            await removeAutoLines(updated);
            setState(refusedState(cart));
          }
        }
      } else if (autoQuantity > 0 && (!qualifies || !isFree(cart))) {
        // Below the threshold, offer over, or the code stopped covering it.
        unlock = lockCart();
        await removeAutoLines(cart);
        setState(qualifies ? refusedState(cart) : null);
        changed = true;
      } else if (autoQuantity > 1) {
        // Only one is free.
        unlock = lockCart();
        for (const [index, id] of getAutoKeys(cart).entries()) {
          await jsonRequest(`${window.routes.cart_change_url}.js`, { id, quantity: index === 0 ? 1 : 0 });
        }
        changed = true;
      } else if (!qualifies) {
        setState(null);
      } else {
        setState('added');
      }

      if (changed) {
        await refreshCartUI();
        if (typeof publish === 'function' && typeof PUB_SUB_EVENTS !== 'undefined') {
          publish(PUB_SUB_EVENTS.cartUpdate, { source: 'cart-auto-add' });
        }
      }
    } catch (e) {
      console.error('cart-auto-add', e);
    } finally {
      unlock();
      running = false;
      if (rerun) {
        rerun = false;
        scheduleSync();
      }
    }
  };

  const scheduleSync = () => {
    clearTimeout(timer);
    timer = setTimeout(sync, 300);
  };

  // Watch every cart mutation on the page (theme, Loop bundles and other apps all use fetch).
  const originalFetch = window.fetch.bind(window);
  window.fetch = function (...args) {
    const request = args[0];
    const url = request && String(request.url || request);
    const result = originalFetch(...args);

    if (url && CART_ENDPOINT_PATTERN.test(url)) {
      result.then(scheduleSync, () => {});
    }

    return result;
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleSync);
  } else {
    scheduleSync();
  }
})();

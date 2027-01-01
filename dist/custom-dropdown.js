(function () {
  const SELECTOR = 'select:not([data-custom-dropdown-disabled])';
  let activeDropdown = null;
  const registry = new Map();

  function escapeHTML(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isMobile() {
    return window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
  }

  function closeActiveDropdown(trigger) {
    if (!activeDropdown) return;
    if (activeDropdown.trigger === trigger) {
      activeDropdown.close();
      activeDropdown = null;
    }
  }

  function createDropdown(select) {
    if (select.dataset.customDropdownInitialized === 'true') return;

    const wrapper = document.createElement('div');
    wrapper.className = 'custom-select';
    wrapper.setAttribute('data-custom-select', '');
    wrapper.style.boxSizing = 'border-box';

    const nativeSelect = select;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = ['custom-select__trigger', ...Array.from(nativeSelect.classList)].join(' ');
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');

    const label = document.createElement('span');
    label.className = 'custom-select__label';
    const chevron = document.createElement('span');
    chevron.className = 'custom-select__chevron';
    chevron.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>';

    trigger.appendChild(label);
    trigger.appendChild(chevron);

    const menu = document.createElement('div');
    menu.className = 'custom-select__menu';
    menu.setAttribute('role', 'listbox');

    nativeSelect.parentNode.insertBefore(wrapper, nativeSelect);
    wrapper.appendChild(nativeSelect);
    wrapper.appendChild(trigger);
    wrapper.appendChild(menu);

    const state = {
      trigger,
      menu,
      wrapper,
      select: nativeSelect,
      options: [],
      selectedIndex: -1,
      highlightedIndex: -1,
      open: false,
      focusInside: false,
    };

    function syncSelection() {
      const selectedOption = nativeSelect.options[nativeSelect.selectedIndex];
      label.textContent = selectedOption ? selectedOption.text : '';
      state.options.forEach((optionEl, index) => {
        optionEl.classList.toggle('is-selected', index === nativeSelect.selectedIndex);
        optionEl.setAttribute('aria-selected', index === nativeSelect.selectedIndex ? 'true' : 'false');
      });
    }

    function renderOptions() {
      menu.innerHTML = '';
      state.options = [];
      Array.from(nativeSelect.options).forEach((option, index) => {
        const optionEl = document.createElement('button');
        optionEl.type = 'button';
        optionEl.className = 'custom-select__option';
        optionEl.setAttribute('role', 'option');
        optionEl.setAttribute('data-index', String(index));
        optionEl.textContent = option.text;

        if (option.disabled) {
          optionEl.classList.add('is-disabled');
          optionEl.setAttribute('aria-disabled', 'true');
        }

        optionEl.addEventListener('click', () => {
          if (optionEl.classList.contains('is-disabled')) return;
          nativeSelect.selectedIndex = index;
          nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
          syncSelection();
          close();
        });

        menu.appendChild(optionEl);
        state.options.push(optionEl);
      });
      syncSelection();
    }

    // Keep the menu fully inside the viewport: shrink it to the space
    // available below the trigger, or flip it above when there isn't enough
    // room. Overflow then scrolls inside the menu itself — using the page
    // scrollbar to reach cut-off options fires the outside-click handler and
    // closes the dropdown, leaving them unreachable without a wheel/touchpad.
    function fitMenuToViewport() {
      const MARGIN = 12;
      const MAX = 320;
      const MIN = 140;
      const triggerRect = trigger.getBoundingClientRect();
      const below = window.innerHeight - triggerRect.bottom - MARGIN;
      const above = triggerRect.top - MARGIN;
      wrapper.classList.remove('menu-above');
      let height;
      if (below >= MIN) {
        height = Math.min(MAX, below);
      } else if (above >= MIN) {
        wrapper.classList.add('menu-above');
        height = Math.min(MAX, above);
      } else if (above > below) {
        wrapper.classList.add('menu-above');
        height = Math.max(Math.min(MAX, above), MIN);
      } else {
        height = Math.max(Math.min(MAX, below), MIN);
      }
      menu.style.maxHeight = `${height}px`;
    }

    function open() {
      if (state.open) return;
      if (isMobile()) return;
      if (activeDropdown && activeDropdown !== state) {
        activeDropdown.close();
      }
      state.open = true;
      wrapper.classList.add('is-open');
      trigger.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      activeDropdown = state;
      syncSelection();
      fitMenuToViewport();
      setHighlightedIndex(nativeSelect.selectedIndex >= 0 ? nativeSelect.selectedIndex : 0);
      document.addEventListener('mousedown', handleOutsideClick);
      document.addEventListener('keydown', handleKeydown);
    }

    function close() {
      if (!state.open) return;
      state.open = false;
      wrapper.classList.remove('is-open');
      trigger.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
      if (activeDropdown === state) {
        activeDropdown = null;
      }
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeydown);
    }

    function setHighlightedIndex(index) {
      const safeIndex = Math.max(0, Math.min(index, state.options.length - 1));
      state.options.forEach((optionEl, optionIndex) => {
        const isHighlighted = optionIndex === safeIndex;
        optionEl.classList.toggle('is-highlighted', isHighlighted);
      });
      state.highlightedIndex = safeIndex;
      // Keep the highlighted option visible inside the menu (on open and
      // during arrow-key navigation) via the menu's own scroll.
      const el = state.options[safeIndex];
      if (el && state.open) {
        const menuRect = menu.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        if (elRect.bottom > menuRect.bottom) {
          menu.scrollTop += elRect.bottom - menuRect.bottom;
        } else if (elRect.top < menuRect.top) {
          menu.scrollTop -= menuRect.top - elRect.top;
        }
      }
    }

    function handleOutsideClick(event) {
      if (!wrapper.contains(event.target)) {
        close();
      }
    }

    function handleKeydown(event) {
      if (!state.open) return;
      const key = event.key;
      if (key === 'Escape') {
        event.preventDefault();
        close();
        trigger.focus();
      } else if (key === 'ArrowDown') {
        event.preventDefault();
        const nextIndex = state.highlightedIndex + 1;
        if (nextIndex < state.options.length) {
          setHighlightedIndex(nextIndex);
        }
      } else if (key === 'ArrowUp') {
        event.preventDefault();
        const nextIndex = state.highlightedIndex - 1;
        if (nextIndex >= 0) {
          setHighlightedIndex(nextIndex);
        }
      } else if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        const option = state.options[state.highlightedIndex];
        if (option && !option.classList.contains('is-disabled')) {
          const index = Number(option.getAttribute('data-index'));
          nativeSelect.selectedIndex = index;
          nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
          syncSelection();
          close();
        }
      }
    }

    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      if (state.open) {
        close();
      } else {
        open();
      }
    });

    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });

    nativeSelect.addEventListener('change', syncSelection);
    nativeSelect.addEventListener('mousedown', () => {
      state.focusInside = true;
    });
    nativeSelect.addEventListener('focus', () => {
      state.focusInside = true;
    });

    nativeSelect.style.display = 'none';
    nativeSelect.dataset.customDropdownInitialized = 'true';
    state.renderOptions = renderOptions;
    registry.set(nativeSelect, state);
    renderOptions();
    syncSelection();
    trigger.setAttribute('aria-label', nativeSelect.getAttribute('aria-label') || nativeSelect.name || 'Select');
    wrapper.classList.toggle('is-disabled', nativeSelect.disabled);
    if (nativeSelect.disabled) {
      trigger.disabled = true;
    }

    return state;
  }

  function initDropdowns(root = document) {
    root.querySelectorAll(SELECTOR).forEach((select) => {
      if (select.dataset.customDropdownInitialized === 'true') return;
      createDropdown(select);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initDropdowns();
  });

  window.CustomDropdown = {
    init: initDropdowns,
    refresh: function (select) {
      if (!select) return;
      const state = registry.get(select);
      if (!state) return;
      state.renderOptions();
      state.wrapper.classList.toggle('is-disabled', select.disabled);
      state.trigger.disabled = select.disabled;
    },
  };
})();

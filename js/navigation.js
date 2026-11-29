export const TABS = ['today', 'kit', 'places', 'more'];

export function updateTabbar(currentTab, root = document) {
  root.querySelectorAll('.tabbar__item').forEach((button) => {
    const active = button.dataset.tab === currentTab;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
}

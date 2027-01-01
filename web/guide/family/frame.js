// One set of section links serves both the rail and the native mobile menu.
(() => {
  const rail = document.querySelector(".rail");
  const menu = rail.querySelector("details");
  const close = () => { menu.open = false; };
  rail.querySelector("nav").addEventListener("click", event => {
    if (event.target.closest("a")) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.open) {
      close();
      menu.querySelector("summary").focus();
    }
  });
  document.addEventListener("click", event => { if (!rail.contains(event.target)) close(); });
  const items = Array.from(rail.querySelectorAll('nav a[href^="#"]'), link => ({
    link, section: document.getElementById(link.hash.slice(1))
  })).filter(item => item.section);
  let selected;
  function current() {
    const y = Math.min(180, innerHeight / 3);
    let active = items[0];
    for (const item of items) {
      if (!item.section.hidden && item.section.getBoundingClientRect().top <= y) active = item;
    }
    if (selected === active) return;
    selected = active;
    for (const item of items) {
      if (item === active) item.link.setAttribute("aria-current", "location");
      else item.link.removeAttribute("aria-current");
    }
  }
  window.addEventListener("scroll", current, { passive: true });
  window.addEventListener("resize", current);
  current();
})();

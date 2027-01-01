// Keep bookmarks and links in older desktop builds working. Only the guide
// moves. The vault dashboard and self-hosted copies keep their own origins.
if (location.origin === "https://energon-a-secas.github.io" &&
    ["/envtrove", "/envtrove/", "/envtrove/index.html"].includes(location.pathname)) {
  location.replace("https://envtrove.neorgon.org/" + location.search + location.hash);
}

const steps = [...document.querySelectorAll(".steps li button")];
const descriptions = [
  "File discovery showing three projects with examples and defaults hidden",
  "Create an encrypted library at ~/envtrove/.envs",
  "Review names selected for the shop project's development environment",
  "Project overrides, inherited defaults and a repeated value group",
  "Preview the names being written to the shop project's .env.local",
];
const picture = document.querySelector("#picture");
const zoom = document.querySelector("dialog");
const back = document.querySelector("#back");
const next = document.querySelector("#next");
let current = 0;
function show(index, updateLink = true) {
  if (updateLink) {
    const url = new URL(location.href);
    url.hash = "walkthrough";
    url.searchParams.set("step", steps[index].getAttribute("aria-controls"));
    history.replaceState(null, "", url);
  }
  current = index;
  steps.forEach((button, i) => {
    const id = button.getAttribute("aria-controls");
    button.setAttribute("aria-expanded", String(index === i));
    document.getElementById(id).hidden = index !== i;
    if (index === i) {
      picture.src = "screens/" + id + ".png";
      picture.alt = descriptions[i];
    }
  });
  document.querySelector("#progress").textContent = (index + 1) + " of " + steps.length;
  back.disabled = index === 0;
  next.textContent = index === steps.length - 1 ? "Start over ↺" : "Next step →";
}
steps.forEach((button, i) => button.addEventListener("click", () => show(i)));
back.addEventListener("click", () => show(current - 1));
next.addEventListener("click", () => show((current + 1) % steps.length));
for (const button of document.querySelectorAll("#expand, #screen")) {
  button.addEventListener("click", () => {
    const image = zoom.querySelector("img");
    image.src = picture.src;
    image.alt = picture.alt;
    zoom.showModal();
    const x = [0.8, 0.42, 0.5, 0.45, 0.55][current];
    zoom.scrollLeft = (zoom.scrollWidth - zoom.clientWidth) * x;
    zoom.scrollTop = (zoom.scrollHeight - zoom.clientHeight) * (current === 0 ? 0.9 : 0.5);
  });
}
zoom.addEventListener("click", e => {
  if (e.target !== zoom.querySelector("img")) zoom.close();
});
function syncStep() {
  const requested = new URLSearchParams(location.search).get("step");
  show(Math.max(0, steps.findIndex(button => button.getAttribute("aria-controls") === requested)), false);
}
syncStep();
document.querySelector(".controls").hidden = false;
document.querySelector("#expand").hidden = false;
window.addEventListener("popstate", syncStep);
document.querySelector(".steps").addEventListener("keydown", event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (!delta) return;
  event.preventDefault();
  show((current + delta + steps.length) % steps.length);
  steps[current].focus({ preventScroll: true });
});

const level = document.querySelector("#level");
const override = document.querySelector("#override");
function updateExample() {
  document.querySelector("#shop").textContent = level.value;
  document.querySelector("#blog").textContent = override.checked ? "error" : level.value;
  document.querySelector("#outcome").textContent = override.checked
    ? "Shop uses " + level.value + ". Blog keeps its error override."
    : "Both projects inherit " + level.value + ".";
}
level.addEventListener("change", updateExample);
override.addEventListener("change", updateExample);
updateExample();

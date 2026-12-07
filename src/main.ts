// Bootstrap. The real UI (src/ui) is mounted here later.
const root = document.getElementById("app");
if (root === null) {
  throw new Error("missing #app element");
}
const p = document.createElement("p");
p.textContent = "EmberMesh flasher: coming soon.";
root.append(p);

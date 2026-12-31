import fs from "node:fs";

for (const dir of ["skills", "assets"]) {
  const source = new URL(`../${dir}/`, import.meta.url);
  const destination = new URL(`../dist/${dir}/`, import.meta.url);
  fs.rmSync(destination, { recursive: true, force: true });
  if (fs.existsSync(source)) {
    fs.cpSync(source, destination, { recursive: true, errorOnExist: true });
  }
}

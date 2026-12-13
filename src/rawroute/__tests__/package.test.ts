import upstream from "../../../package.json";
import local from "../../package.json";

test("the private Bun package tracks the fork's version and runtime dependencies", () => {
  expect(local).toMatchObject({
    private: true,
    name: upstream.name,
    version: upstream.version,
    license: upstream.license,
  });
  expect(local.dependencies).toEqual(upstream.dependencies);
});

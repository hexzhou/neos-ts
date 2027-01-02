import postcss from "postcss";
import ts from "typescript";

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function tryParseUrl(value, base) {
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
}

function entries(value, keys = [], leaves = new Map()) {
  leaves.set(JSON.stringify(keys), { path: keys.join("."), value });
  if (isObject(value) || Array.isArray(value)) {
    for (const [key, item] of Object.entries(value))
      entries(item, [...keys, key], leaves);
  }
  return leaves;
}

function interpolation(text) {
  return [
    ...new Set(
      [...text.matchAll(/{{\s*-?\s*([^,{}]+?)(?:\s*,[^{}]+)?\s*}}/g)].map((m) =>
        m[1].trim(),
      ),
    ),
  ].sort();
}

export function checkLocales(locales) {
  const [reference, ...others] = Object.keys(locales);
  const canonical = entries(locales[reference]);
  const errors = [];
  for (const lang of others) {
    const current = entries(locales[lang]);
    for (const [key, { path, value }] of canonical) {
      const other = current.get(key)?.value;
      if (!current.has(key))
        errors.push(
          lang + " " + path + " missing (present in " + reference + ")",
        );
      else if (
        typeof value !== typeof other ||
        isObject(value) !== isObject(other) ||
        Array.isArray(value) !== Array.isArray(other)
      ) {
        errors.push(lang + " " + path + " uses a different structure");
      } else if (typeof value === "string") {
        const expected = interpolation(value);
        const actual = interpolation(other);
        if (JSON.stringify(expected) !== JSON.stringify(actual))
          errors.push(
            lang +
              " " +
              path +
              " expected interpolation " +
              expected.join(", ") +
              "; found " +
              actual.join(", "),
          );
      }
    }
    for (const [key, { path }] of current)
      if (!canonical.has(key))
        errors.push(lang + " " + path + " missing from " + reference);
  }
  return errors;
}

function parseStyles(source) {
  // Preserve line positions, Sass interpolation and URLs while hiding // comments from PostCSS.
  const substitutions = [];
  const stripped = source.replace(
    /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\([^)]*\)|\/\*[\s\S]*?\*\/)|(\/\/[^\n]*)/gi,
    (match, comment) => (comment ? " ".repeat(match.length) : match),
  );
  const ast = postcss.parse(
    stripped.replace(/#\{[^{}\n]*\}/g, (match) => {
      substitutions.push(match);
      return "__neos_sass_" + (substitutions.length - 1) + "__";
    }),
  );
  const restore = (value) =>
    value.replace(/__neos_sass_(\d+)__/g, (_, index) => substitutions[index]);
  ast.walkDecls((node) => {
    node.value = restore(node.value);
  });
  ast.walkRules((node) => {
    node.selector = restore(node.selector);
  });
  return ast;
}

export function checkGalleryStyles(source, file) {
  const errors = [];
  parseStyles(source).walkDecls((decl) => {
    const where = file + ":" + decl.source.start.line;
    if (
      /^border-(?:left|inline-start)(?:-color)?$/i.test(decl.prop) &&
      /var\(\s*--gold\s*[,)]/i.test(decl.value)
    ) {
      errors.push(where + " gold left-edge accents are not allowed");
    }
    if (
      !/^(?:(?:min|max)-)?(?:width|inline-size)$|^--(?:art|gallery)-width$/i.test(
        decl.prop,
      )
    )
      return;
    const selectors = [];
    for (let parent = decl.parent; parent; parent = parent.parent) {
      if (parent.type === "rule") selectors.push(parent.selector);
    }
    const selector = selectors.join(" ");
    if (
      /\.[\w-]*gallery\b|\[data-[\w-]*gallery\b/i.test(selector) &&
      /\[\s*data-duel-desktop(?=[\s\]=])/.test(
        selector.replace(/:not\([^()]*\)/g, ""),
      )
    ) {
      errors.push(
        where + " gallery width must use the viewport, not data-duel-desktop",
      );
    }
  });
  return errors;
}

function sourceFile(source) {
  return ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
}

function findNodes(root, predicate) {
  const nodes = [];
  function visit(node) {
    if (predicate(node)) nodes.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return nodes;
}

function normalizeHexColor(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return (
      "#" +
      trimmed[1] +
      trimmed[1] +
      trimmed[2] +
      trimmed[2] +
      trimmed[3] +
      trimmed[3]
    );
  }
  return undefined;
}

export function checkPalette(palette, matScss, pixi) {
  const errors = [];
  const paletteSource = sourceFile(palette);
  let tokenHex;
  for (const stmt of paletteSource.statements) {
    if (
      ts.isVariableStatement(stmt) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.name.text === "PLAYABLE_COLOR" &&
          decl.initializer &&
          ts.isStringLiteral(decl.initializer)
        ) {
          tokenHex = normalizeHexColor(decl.initializer.text);
        }
      }
    }
  }
  if (!tokenHex) {
    errors.push("palette.ts must export a hex PLAYABLE_COLOR constant");
  }

  let cssHex;
  parseStyles(matScss).walkDecls("--playable", (decl) => {
    cssHex = normalizeHexColor(decl.value);
  });
  if (!cssHex || (tokenHex && cssHex !== tokenHex)) {
    errors.push(
      "Mat --playable CSS variable must match PLAYABLE_COLOR (" +
        (tokenHex ?? "missing") +
        ")",
    );
  }

  const pixiSource = sourceFile(pixi);
  const pixiColor = findNodes(
    pixiSource,
    (node) =>
      ts.isImportDeclaration(node) &&
      /(?:^|\/)palette(?:\.ts)?$/.test(node.moduleSpecifier.text),
  )
    .flatMap((node) => node.importClause?.namedBindings?.elements ?? [])
    .find(
      (binding) =>
        (binding.propertyName ?? binding.name).text === "PLAYABLE_COLOR",
    )?.name.text;
  if (
    !pixiColor ||
    !findNodes(
      pixiSource,
      (node) =>
        ts.isIdentifier(node) &&
        node.text === pixiColor &&
        !ts.isImportSpecifier(node.parent) &&
        (node.parent.name !== node ||
          ts.isShorthandPropertyAssignment(node.parent)),
    ).length
  ) {
    errors.push("PixiStage must use the shared PLAYABLE_COLOR token");
  }
  return errors;
}

function parseUrl(value, schemes) {
  if (
    typeof value !== "string" ||
    !/^[a-z]+:\/\/[^/?#\\]/i.test(value) ||
    /[\s\\]/.test(value)
  )
    return;
  const url = tryParseUrl(value);
  if (
    url &&
    schemes.includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.hash
  )
    return url;
}

function httpsOrigin(value) {
  if (!/^https:\/\/(?:\[[a-f0-9:.]+\]|[^\s:/\\?#@]+)(?::\d+)?\/?$/i.test(value))
    return;
  return parseUrl(value, ["https:"])?.origin;
}

function compareShape(dev, prod, path, errors) {
  if (isObject(dev) && isObject(prod)) {
    for (const key of new Set([...Object.keys(dev), ...Object.keys(prod)])) {
      const child = path ? path + "." + key : key;
      if (Object.hasOwn(dev, key) && Object.hasOwn(prod, key)) {
        if (child !== "resourceMirrors")
          compareShape(dev[key], prod[key], child, errors);
      } else
        errors.push(
          child +
            " missing from " +
            (Object.hasOwn(dev, key) ? "production" : "development"),
        );
    }
  } else if (Array.isArray(dev) && Array.isArray(prod)) {
    // Keyed config collections can reorder entries without changing their contract.
    const keyed = [...dev, ...prod].every(
      (item) => isObject(item) && typeof item.name === "string",
    );
    if (keyed) {
      compareShape(
        Object.fromEntries(dev.map((item) => [item.name, item])),
        Object.fromEntries(prod.map((item) => [item.name, item])),
        path,
        errors,
      );
    } else {
      for (const [index, item] of dev.entries()) {
        if (index in prod)
          compareShape(item, prod[index], path + "." + index, errors);
      }
      if (dev.length !== prod.length)
        errors.push(path + " has a different length");
    }
  } else if (
    dev === null || prod === null
      ? dev !== prod
      : typeof dev !== typeof prod ||
        isObject(dev) !== isObject(prod) ||
        Array.isArray(dev) !== Array.isArray(prod)
  ) {
    errors.push(path + " has a different data type");
  }
}

export function checkConfig(dev, prod) {
  const errors = [];
  compareShape(dev, prod, "", errors);
  for (const [name, config] of [
    ["development", dev],
    ["production", prod],
  ]) {
    if (!isObject(config)) {
      errors.push(name + " config must be an object");
      continue;
    }
    const mirrors = new Map();
    if (!isObject(config.resourceMirrors))
      errors.push(name + " resourceMirrors must map HTTPS origins");
    for (const [from, to] of Object.entries(config.resourceMirrors ?? {})) {
      const source = httpsOrigin(from);
      const target = typeof to === "string" && httpsOrigin(to);
      if (!source || !target || source === target || mirrors.has(source)) {
        errors.push(
          name +
            " resourceMirrors: invalid or duplicate origin " +
            from +
            " -> " +
            to,
        );
      } else mirrors.set(source, target);
    }
    const requiredMirrors = new Set();
    for (const { path: key, value } of entries(config).values()) {
      if (
        isObject(value) ||
        Array.isArray(value) ||
        key.startsWith("resourceMirrors.")
      )
        continue;
      const cardResource = /^(releaseResource|preReleaseResource)\.[^.]+$/.test(
        key,
      );
      const webResource =
        cardResource ||
        /^env\d+Resource\.[^.]+$/.test(key) ||
        /(?:Url|Api|Server)$/.test(key) ||
        (typeof value === "string" && /^[a-z]+:\/\//i.test(value));
      if (webResource) {
        const url = parseUrl(
          value,
          /WatchUrl$/.test(key) ? ["wss:"] : ["https:", "http:"],
        );
        if (!url) errors.push(name + " " + key + " must be a valid URL");
        // The alternate source must cover every configured host serving card data.
        else if (
          cardResource &&
          !key.endsWith(".img") &&
          url.protocol === "https:"
        )
          requiredMirrors.add(url.origin);
      }
      if (
        (key === "assetsPath" || key === "cdnProxyPath") &&
        !(key === "cdnProxyPath" && value === "") &&
        (typeof value !== "string" || !/^\/(?!\/)[^\s?#\\]+$/.test(value))
      ) {
        errors.push(name + " " + key + " must be a root-relative URL path");
      }
    }
    const serverNames = new Set();
    if (!Array.isArray(config.servers) || !config.servers.length)
      errors.push(name + " servers must be a nonempty list");
    for (const server of Array.isArray(config.servers) ? config.servers : []) {
      if (!isObject(server)) {
        errors.push(name + " has an invalid server entry");
        continue;
      }
      if (
        typeof server.name !== "string" ||
        !server.name ||
        serverNames.has(server.name)
      )
        errors.push(name + " has an invalid or duplicate server name");
      serverNames.add(server.name);
      const { ip, port, path = "" } = server;
      if (
        typeof ip !== "string" ||
        !/^(?:\[[a-f0-9:.]+\]|[a-z0-9.-]+)$/i.test(ip) ||
        typeof port !== "string" ||
        (port !== "" &&
          (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) ||
        typeof path !== "string" ||
        (path && !/^\/(?!\/)[^\s?#\\]*$/.test(path)) ||
        !parseUrl("wss://" + ip + (port ? ":" + port : "") + path, ["wss:"])
      ) {
        errors.push(
          name + " has an invalid WebSocket URL for server " + server.name,
        );
      }
    }
    for (const origin of requiredMirrors)
      if (!mirrors.has(origin))
        errors.push(name + " resourceMirrors lacks " + origin);
  }
  return errors;
}

function wrapperBindings(source) {
  return source.statements
    .filter(ts.isImportDeclaration)
    .flatMap((node) =>
      /(?:^|\/)service\/onSocketMessage(?:\.ts)?$/.test(
        node.moduleSpecifier.text,
      ) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
        ? node.importClause.namedBindings.elements
            .filter(
              (item) =>
                (item.propertyName ?? item.name).text === "withSocketRuntime",
            )
            .map((item) => item.name.text)
        : [],
    );
}

function isWarmLoader(expression, wrappers) {
  return (
    expression &&
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    wrappers.includes(expression.expression.text)
  );
}

function hasWarmLoader(text) {
  const source = sourceFile(text);
  const wrappers = wrapperBindings(source);
  return source.statements
    .filter(ts.isVariableStatement)
    .some(
      (statement) =>
        statement.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        ) &&
        statement.declarationList.declarations.some(
          ({ name, initializer }) =>
            ts.isIdentifier(name) &&
            name.text === "loader" &&
            isWarmLoader(initializer, wrappers),
        ),
    );
}

function dynamicImports(node) {
  return findNodes(
    node,
    (candidate) =>
      ts.isCallExpression(candidate) &&
      candidate.expression.kind === ts.SyntaxKind.ImportKeyword &&
      candidate.arguments.length === 1 &&
      ts.isStringLiteral(candidate.arguments[0]),
  ).map(({ arguments: [specifier] }) => specifier.text);
}

function lazyRouteModules(lazy, router, loadRoute) {
  if (!lazy) return [];
  const modules = dynamicImports(lazy).map((id) => [id]);
  if (!ts.isPropertyAssignment(lazy)) return modules;

  const { initializer } = lazy;
  const returned =
    ts.isArrowFunction(initializer) && !ts.isBlock(initializer.body)
      ? [initializer.body]
      : findNodes(initializer, ts.isReturnStatement).map(
          ({ expression }) => expression,
        );
  const delegates = new Set(
    (ts.isIdentifier(initializer)
      ? [initializer]
      : returned
          .filter((node) => node && ts.isCallExpression(node))
          .map((node) => node.expression)
    )
      .filter(ts.isIdentifier)
      .map(({ text }) => text),
  );
  for (const entry of router.statements.filter(ts.isImportDeclaration)) {
    const bindings = entry.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const { name, propertyName } of bindings.elements) {
      if (!delegates.has(name.text)) continue;
      const from = entry.moduleSpecifier.text;
      const helper = sourceFile(loadRoute(from) ?? "");
      const factory = helper.statements.find(
        (node) =>
          ts.isFunctionDeclaration(node) &&
          node.name?.text === (propertyName ?? name).text &&
          node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
      );
      if (factory)
        modules.push(...dynamicImports(factory).map((id) => [id, from]));
    }
  }
  return modules;
}

export function checkSocketRoutes(router, loadRoute) {
  const source = sourceFile(router);
  const routes = findNodes(source, ts.isObjectLiteralExpression);
  const wrappers = wrapperBindings(source);
  const errors = [];
  for (const route of ["/match", "/duel"]) {
    const definitions = routes.filter((node) =>
      node.properties.some(
        (prop) =>
          ts.isPropertyAssignment(prop) &&
          prop.name.getText().replace(/["']/g, "") === "path" &&
          ts.isStringLiteral(prop.initializer) &&
          [route, route + "/", route + "/*"].includes(
            "/" + prop.initializer.text.replace(/^\//, ""),
          ),
      ),
    );
    if (!definitions.length)
      errors.push(route + " route missing from the router");
    for (const definition of definitions) {
      const loader = definition.properties.find(
        (prop) => prop.name?.getText().replace(/["']/g, "") === "loader",
      );
      // React Router leaves a statically declared loader in place when the lazy
      // module also exports one. That edge must carry the same warmup contract.
      if (loader) {
        if (
          !ts.isPropertyAssignment(loader) ||
          !isWarmLoader(loader.initializer, wrappers)
        ) {
          errors.push(route + " static loader overrides withSocketRuntime");
        }
        continue;
      }
      const lazy = definition.properties.find(
        (prop) => prop.name?.getText().replace(/["']/g, "") === "lazy",
      );
      if (
        !lazyRouteModules(lazy, source, loadRoute).some(([id, from]) =>
          hasWarmLoader(loadRoute(id, from) ?? ""),
        )
      ) {
        errors.push(route + " loader must be wrapped with withSocketRuntime");
      }
    }
  }
  return errors;
}

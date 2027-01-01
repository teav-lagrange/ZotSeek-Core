// Check the source before generating the REST guide and MCP tool definitions.
function missingDescriptions(api) {
  const missing = [];

  function requireDescription(node, path) {
    if (typeof node.description !== 'string' || !node.description.trim()) {
      missing.push(path + '.description');
    }
  }

  // Named components and properties need their own text, even beside a $ref.
  // Inline objects can also occur in arrays, alternatives and response bodies.
  function visit(schema, path, named = false) {
    if (named || schema.properties) requireDescription(schema, path);
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      visit(property, path + '.properties.' + name, true);
    }
    if (schema.items) visit(schema.items, path + '.items');
    for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
      schema[keyword]?.forEach((branch, i) => visit(branch, `${path}.${keyword}[${i}]`));
    }
  }

  function parameters(list, path) {
    for (const parameter of list ?? []) {
      if (parameter.in === 'query') requireDescription(parameter, path + '.parameters.' + parameter.name);
    }
  }

  function content(body, path) {
    for (const [type, media] of Object.entries(body?.content ?? {})) {
      if (media.schema) visit(media.schema, `${path}.content.${type}.schema`);
    }
  }

  for (const [name, schema] of Object.entries(api.components.schemas)) {
    visit(schema, 'components.schemas.' + name, true);
  }
  for (const [path, route] of Object.entries(api.paths)) {
    parameters(route.parameters, 'paths.' + path);
    for (const [method, op] of Object.entries(route)) {
      if (!op.responses) continue;
      const location = `paths.${path}.${method}`;
      parameters(op.parameters, location);
      content(op.requestBody, location + '.requestBody');
      for (const [status, response] of Object.entries(op.responses)) {
        content(response, location + '.responses.' + status);
      }
    }
  }
  return missing;
}

module.exports = { missingDescriptions };

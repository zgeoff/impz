const routeCaller = {
  meta: {
    type: 'problem',
    messages: { caller: 'Use the request caller’s access check for imp writes.' },
    schema: [],
  },
  create(context) {
    return {
      Literal(node) {
        if (node.value === 'impd') {
          context.report({ node, messageId: 'caller' });
        }
      },
      TemplateLiteral(node) {
        if (node.expressions.length === 0 && node.quasis[0]?.value.cooked === 'impd') {
          context.report({ node, messageId: 'caller' });
        }
      },
    };
  },
};

const impzLint = { meta: { name: 'impz' }, rules: { 'route-caller': routeCaller } };

export default impzLint;

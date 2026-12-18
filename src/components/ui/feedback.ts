import { h, type FunctionalComponent } from 'vue';
import { Primitive } from 'reka-ui';
import { LoaderCircle } from 'lucide-vue-next';

/** Persist the semantic element and live region across message and locale updates. */
export const Notice: FunctionalComponent<{ as?: string; role?: string; loading?: boolean }> =
  ({ as = 'div', role, loading }, { attrs, slots }) => h(Primitive, {
    ...attrs, as, role, 'data-slot': loading ? 'loading' : 'notice', 'aria-atomic': 'true',
  }, slots);
Notice.props = { as: String, role: String, loading: Boolean };
Notice.inheritAttrs = false;

export const Spinner: FunctionalComponent = (_, { attrs }) =>
  h(LoaderCircle, { 'aria-hidden': 'true', 'data-slot': 'spinner', ...attrs });
Spinner.inheritAttrs = false;

export const FloatingHint: FunctionalComponent = (_, { attrs, slots }) =>
  h(Primitive, { ...attrs, role: 'tooltip', 'data-slot': 'tooltip-content' }, slots);
FloatingHint.inheritAttrs = false;

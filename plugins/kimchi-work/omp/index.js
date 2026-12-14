// The Kimchi bridge's omp extension. omp discovers extensions on its own, from
// <agentDir>/extensions/<id>/index.js; the bridge installs this module so its
// receipts, status and uninstall cover omp like every other client. Model
// routing is configured separately, in models.yml, by `kimchi-bridge gateway
// enable`; work reporting for omp is not implemented yet — this module is
// intentionally inert.
export default function hook() {}

// Loaded only by the isolated Gateway via a generated plugin entry.
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {createFlightsPlugin} from '../../plugins/kurumi-flights/index.js';
import {airportCatalog} from '../../plugins/kurumi-flights/flyclaw.js';
import {FlightError, chinaTime, legKey} from '../../plugins/kurumi-flights/policy.js';

const root = process.env.OPENCLAW_STATE_DIR;
const data = () => JSON.parse(readFileSync(join(root, 'flight-fixture.json'), 'utf8'));
const catalog = airportCatalog(Object.fromEntries([
  ['SHA', '上海', '虹桥'], ['PVG', '上海', '浦东'], ['PEK', '北京', '首都'], ['PKX', '北京', '大兴'],
].map(([iata, city_cn, name_cn]) => [iata, {iata, city_cn, name_cn, country_cn: '中国'}])));

export default createFlightsPlugin({
  sourceFactory: () => ({catalog, async lookup() {
    const {departure, lookupError} = data();
    if (lookupError) throw new FlightError(lookupError);
    const base = {date: chinaTime(departure).slice(0,10), departure, arrival: departure + 7200000,
      flightNumber: 'MU5101', operatingNumber: 'MU5101', origin: 'SHA', destination: 'PEK', source: 'fixture'};
    return {items: [base, {...base, origin: 'PVG'}, {...base, destination: 'HKG'}]};
  }}),
  dynamicSource: {id: 'qualified-fixture', async observe(flight) {
    const {state, dynamicError} = data();
    if (dynamicError) throw new FlightError(dynamicError);
    return {...state, at: Date.now(), leg: legKey(flight)};
  }},
  trackingOptions: {interval: 1000, dailyBudget: 1000},
});

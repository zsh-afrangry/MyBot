// Loaded only by the isolated Gateway via a generated plugin entry.
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {createFlightsPlugin} from '../../plugins/kurumi-flights/index.js';
import {airportCatalog} from '../../plugins/kurumi-flights/flyclaw.js';
import {FlightError, chinaTime} from '../../plugins/kurumi-flights/policy.js';

const root = process.env.OPENCLAW_STATE_DIR;
const data = () => JSON.parse(readFileSync(join(root, 'flight-fixture.json'), 'utf8'));
const catalog = airportCatalog(Object.fromEntries([
  ['SHA', '上海', '虹桥'], ['PVG', '上海', '浦东'], ['PEK', '北京', '首都'], ['PKX', '北京', '大兴'],
].map(([iata, city_cn, name_cn]) => [iata, {iata, city_cn, name_cn, country_cn: '中国'}])));
const timestamp = at => chinaTime(at).replace('T', ' ');
async function consumerCall(key, name, args) {
  const {departure, state, dynamicError} = data();
  if (key !== 'fixture-key') throw new FlightError('unexpected_fixture_key');
  if (dynamicError === 'consumer_credits_exhausted') {
    return {isError: true, structuredContent: {error: {code: 'INSUFFICIENT_CREDITS'}}};
  }
  if (dynamicError) throw new FlightError(dynamicError);
  if (name !== 'getFlightStatus' || !['HO5324', 'MU5101'].includes(args.fnum) || args.date !== chinaTime(departure).slice(0, 10)) {
    throw new FlightError('unexpected_fixture_call');
  }
  return {structuredContent: {kind: 'collection', items: [{
    FlightNo: args.fnum, FlightDepcode: args.dep, FlightArrcode: args.arr,
    shareFlight: args.fnum === 'HO5324' ? 'MU5101' : '',
    FlightDeptimePlanDate: timestamp(departure), FlightArrtimePlanDate: timestamp(departure + 7200000),
    FlightState: state.landed ? '到达' : state.delayed ? '延误' : '计划',
    BoardState: state.boardingStarted ? '正在登机' : '',
    FlightDeptimeDate: '', FlightArrtimeDate: state.landed ? timestamp(Date.now()) : '',
  }]}};
}

export default createFlightsPlugin({
  sourceFactory: () => ({catalog, async lookup() {
    const {departure, lookupError} = data();
    if (lookupError) throw new FlightError(lookupError);
    const base = {date: chinaTime(departure).slice(0,10), departure, arrival: departure + 7200000,
      flightNumber: 'HO5324', operatingNumber: null, origin: 'SHA', destination: 'PEK', source: 'FlyClaw/fixture'};
    return {items: [base, {...base, origin: 'PVG'}, {...base, destination: 'HKG'}]};
  }}),
  consumerCall,
  trackingIntervalMs: 1000,
});

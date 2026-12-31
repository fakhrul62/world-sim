// Order in which the living systems are created inside a city patch.
// city.groundSys, city.buildings and city.roads already exist when these run.
import { Trees } from './trees.js';
import { Traffic } from './traffic.js';
import { People } from './people.js';
import { Birds } from './birds.js';
import { Weather } from './weather.js';
import { Water } from './water.js';
import { Debris } from './debris.js';
import { CycloneSystem } from './cyclone.js';
import { Rooftops } from './rooftops.js';
import { Signs } from './signs.js';
import { Facades } from './facades.js';
import { Props } from './props.js';
import { RealData } from './realdata.js';
import { HorizonSkyline } from './horizon.js';

export function registerCitySystems(app) {
  const step = (label, f, make) => async (city, progress) => { if (label) { progress(label, f); await pause(); } return city.disposed ? null : make(city); };
  app.cityPlugins = [
    step(null, 0, (city) => (city.weather = new Weather(city))),
    step('Fitting out the rooftops…', 0.84, (city) => (city.rooftops = new Rooftops(city))),
    step('Planting trees…', 0.86, (city) => (city.trees = new Trees(city))),
    step('Putting up signs and street furniture…', 0.88, (city) => (city.signs = new Signs(city))),
    step(null, 0, (city) => (city.facades = new Facades(city))),          // after the signs: it keeps clear of them
    step(null, 0, (city) => (city.props = new Props(city))),
    step('Starting traffic…', 0.9, (city) => (city.traffic = new Traffic(city))),
    step('Waking the city…', 0.94, (city) => (city.people = new People(city))),
    step(null, 0, (city) => (city.birds = new Birds(city))),
    step('Filling lakes and drains…', 0.97, (city) => (city.water = new Water(city))),
    step(null, 0, (city) => (city.debris = new Debris(city))),
    step(null, 0, (city) => (city.cyclones = new CycloneSystem(city))),
    step(null, 0, (city) => (city.realdata = new RealData(city))),
    step(null, 0, (city) => (city.horizon = new HorizonSkyline(city))),
  ];
}
const pause = () => new Promise((r) => setTimeout(r, 0));

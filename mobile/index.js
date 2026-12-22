import { registerRootComponent } from 'expo';

// Define the background location task in the global scope before the app renders.
import './src/location';
import App from './App';

registerRootComponent(App);

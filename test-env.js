import dotenv from "dotenv";

dotenv.config();

console.log("Environment:", process.env.NODE_ENV);
console.log("Port:", process.env.PORT);
console.log("Sonar URL:", process.env.SONAR_HOST_URL);